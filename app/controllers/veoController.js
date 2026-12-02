const { getSetupValue } = require("../services/setupCache.service");
const { getRuntimeStats } = require("../services/apiKeyRuntime.service");
const { TokenCaptchaManager } = require("../modules/captcha.module");
const { veo3Video } = require("../modules/veo3.module.js");
const { v4: uuidv4 } = require("uuid"); // Import UUID
const { TokenCaptchaImageManager } = require("../modules/captchaImage.module.js");
const { sendCallback } = require("../modules/web_hook.module.js");
const { execFile } = require("child_process");
const { Setup, RequestData } = require("../models");
const { dbQueue } = require("../utils/dbQueue");

function resolveRequestType(flowUrl = "") {
  if (flowUrl.includes("batchGenerateImages") || flowUrl.includes("upsampleImage")) {
    return "image";
  }
  return "video";
}

function saveSuccessRequestData({
  userId,
  taskId,
  attempt,
  flowUrl,
  userAgent,
  secChUa,
}) {
  return dbQueue
    .add(() =>
      RequestData.create({
        userId,
        taskId,
        attempt,
        flowUrl: String(flowUrl || "").slice(0, 512),
        requestType: resolveRequestType(flowUrl),
        userAgent: userAgent || null,
        secChUa: secChUa || null,
      })
    )
    .catch((err) => {
      console.error("[requestData] save error:", err.message);
    });
}

const tokenVideoManager = new TokenCaptchaManager();
const tokenImageManager = new TokenCaptchaImageManager();
const rejectBrowserIds = new Set();

const addTokenCaptcha = async (req, res) => {
    try {
        const { tokenCaptcha, browserId, type = "video", fingerprint = {} } = req.body;

        if (browserId) {
            // if (rejectBrowserIds.has(browserId)) {
            //     return res.status(403).json({
            //         success: false,
            //         message: 'Browser ID bị từ chối'
            //     });
            // }
        }
        if (!tokenCaptcha) {
            return res.status(400).json({
                success: false,
                message: 'Token captcha là bắt buộc'
            });
        }
        const isValid = tokenCaptcha?.startsWith("HF");
        if (isValid) {
            return res.status(400).json({
                success: false,
                message: `Token sai định dạng [veo] ${tokenCaptcha.slice(0, 10)}`
            });
        }

        const newTokenCaptcha = `${tokenCaptcha}|${fingerprint?.userAgent || ""} | ${fingerprint?.secChUa || ""}`
        if (type === "video") {
            const added = tokenVideoManager.addToken(newTokenCaptcha);
            if (!added) {
                return res.status(409).json({
                    success: false,
                    message: 'Token đã tồn tại trong hệ thống'
                });
            }

            return res.status(200).json({
                success: true,
                message: 'Thêm token thành công',
                type: "video",
                validTokenCount: tokenVideoManager.getValidTokenCount()
            });

        } else {
            const added = tokenImageManager.addToken(newTokenCaptcha);
            if (!added) {
                return res.status(409).json({
                    success: false,
                    message: 'Token đã tồn tại trong hệ thống'
                });
            }
            return res.status(200).json({
                success: true,
                message: 'Thêm token thành công',
                type: "image",
                validTokenCount: tokenImageManager.getValidTokenCount()
            });
        }
    } catch (error) {
        return res.status(500).json({
            success: false,
            message: 'Lỗi server',
            error: error.message
        });
    }
};
let numberQuer = 0
let requireGenvideo = 0;
let requireImage = 0;




const waitForTokenCaptcha = async (isGenvideo = true) => {
    numberQuer++;
    if (isGenvideo) {
        requireGenvideo++;
    } else {
        requireImage++;
    }
    return new Promise((resolve) => {
        let done = false;
        let checkInterval;
        let timeoutId;
        const finish = (result) => {
            if (done) return;
            done = true;
            if (isGenvideo) requireGenvideo--;
            else requireImage--;
            numberQuer--;
            if (checkInterval) clearInterval(checkInterval);
            if (timeoutId) clearTimeout(timeoutId);
            resolve(result);
        };
        if (true) {
            // const runAds = async () => {
            //     try {
            //         const tokenNew = await getGeminiToken()
            //         if (tokenNew) {
            //             console.log("Add token")
            //             tokenVideoManager.addToken(tokenNew);
            //         }
            //     } catch (error) {  }
            // }
            // runAds()
        }
        if (isGenvideo) {
            checkInterval = setInterval(() => {
                const token = tokenVideoManager.getToken();
                if (token) {
                    finish(token);
                }
            }, 200);
            timeoutId = setTimeout(() => {
                finish(null);
            }, 120 * 1000);
        }
        else {
            checkInterval = setInterval(() => {
                const token = tokenImageManager.getToken();
                if (token) {
                    finish(token);
                }
            }, 200);
            timeoutId = setTimeout(() => {
                finish(null);
            }, 120 * 1000);
        }
    });
};

const payToken = async (req, res) => {
    const userId = req.user.id;
    const requireType = req.query.type || "video";

    try {
        // 2️⃣ Lấy captcha token
        const dataNewToken = await waitForTokenCaptcha(requireType === "video");
        const [rawToken = "", rawUserAgent = "", rawSecChUa = ""] = (dataNewToken?.token || "").split("|");
        const token = rawToken.trim();
        const userAgent = rawUserAgent.trim();
        const secChUa = rawSecChUa.trim();
        if (!token) {
            throw { code: 408, message: "Captcha token timeout" };
        }
        const countTokens = tokenVideoManager.getValidTokenCount();
        console.log(`${userId} => Provided captcha token: `, countTokens);

        return res.status(200).json({
            success: true,
            token,
            age: dataNewToken?.age,
            userAgent,
            secChUa,
            countTokens: countTokens
        });

    } catch (error) {

        return res.status(error.code || 500).json({
            success: false,
            message: error.message || "Internal server error"
        });
    }
};
const getTokenAval = async (req, res) => {
    try {
        const countTokens = tokenVideoManager.getValidTokenCount();
        return res.status(200).json({
            success: true,
            countTokens: countTokens
        });
    } catch (error) {
        return res.status(500).json({
            success: false,
            message: 'Server error',
            error: error.message
        });
    }
}



const MAX_VEO_TASK = 50;
const RETRY = 200;
const VEO_QUEUE_RESTART_LIMIT = 200;

/* ===================== QUEUE CORE ===================== */

let runningVeoTasks = 0;
let veoQueue = [];
const statusTasks = new Map();
let pm2RestartScheduled = false;

function restartIndexIfQueueOverflow() {
    if (veoQueue.length <= VEO_QUEUE_RESTART_LIMIT) return;
    if (pm2RestartScheduled) return;

    pm2RestartScheduled = true;
    console.error(
        `[veoQueue] length ${veoQueue.length} > ${VEO_QUEUE_RESTART_LIMIT}, pm2 restart index`
    );

    execFile("pm2", ["restart", "index"], (err, stdout, stderr) => {
        if (stdout) console.log(stdout.trim());
        if (err) {
            pm2RestartScheduled = false;
            console.error("[veoQueue] pm2 restart failed:", err.message);
            if (stderr) console.error(stderr.trim());
        }
    });
}

const runVeoQueue = () => {
    if (runningVeoTasks >= MAX_VEO_TASK) return;
    if (veoQueue.length === 0) return;

    const task = veoQueue.shift();
    runningVeoTasks++;

    task()
        .catch(err => {
            console.error("VEO TASK ERROR:", err);
        })
        .finally(async () => {
            await new Promise(r => setTimeout(r, 5000));
            runningVeoTasks--;
            runVeoQueue();
        });
};

/* ===================== MAIN HANDLER ===================== */
let countTasks = 0;


const logsData = {
    success: 0,
    error: 0
}


const createFlow = async (req, res) => {
    const userId = req.user.id;
    try {
        const { flow_auth_token, body_json, flow_url, is_proxy = false, proxy = "" } = req.body;


        console.log("body_json: ", body_json);
        
        if (!body_json) return res.status(400).json({ success: false, message: "body_json is required" });
        if (!flow_auth_token) return res.status(400).json({ success: false, message: "flow_auth_token is required" });
        if (!flow_url) return res.status(400).json({ success: false, message: "flow_url is required" });

        countTasks++;
        /* ====== INIT TASK ====== */
        const taskId = uuidv4();

        statusTasks.set(taskId, {
            success: false,
            code: "queued",
            message: "Task is waiting in queue"
        });

        /* ====== CREATE QUEUE TASK ====== */
        const createTask = async () => {
            try {
                statusTasks.set(taskId, {
                    success: false,
                    code: "processing",
                    message: "Task is being processed",
                    userId,
                });

                for (let attempt = 1; attempt <= RETRY; attempt++) {
                    const isImage = flow_url.includes("batchGenerateImages") || flow_url.includes("upsampleImage");
                    const dataNewToken = await waitForTokenCaptcha(!isImage);
                    const [rawToken = "", rawUserAgent = "", rawSecChUa = ""] = (dataNewToken?.token || "").split("|");
                    const token = rawToken.trim();
                    const userAgent = rawUserAgent.trim();
                    const secChUa = rawSecChUa.trim();
                    if (!token) continue;
                    if (body_json?.clientContext?.recaptchaContext) {
                        try {
                            body_json.clientContext.recaptchaContext.token = token;
                        } catch (error) {
                            console.error("Error setting recaptchaContext token:", error);
                        }
                    } else {
                        if (body_json?.agentClientContext?.recaptchaContext) {
                            try { body_json.agentClientContext.recaptchaContext.token = token; } catch { }
                        } else {
                            try { body_json.clientContext = { recaptchaToken: token }; } catch { }
                        }
                    }
                    if (flow_url.includes("batchGenerateImages")) {
                        for (let i = 0; i < body_json.requests.length; i++) {
                            if (body_json.requests[i]?.clientContext?.recaptchaContext) {
                                try { body_json.requests[i].clientContext.recaptchaContext.token = token; } catch (error) {
                                    console.error("Error setting recaptchaContext token for image:", error);
                                }
                            } else {
                                try { body_json.requests[i].clientContext.recaptchaToken = token; } catch { }
                            }
                        }
                    }

                    const veo3 = new veo3Video(flow_auth_token, is_proxy, proxy, userAgent, secChUa);
                    const result = await veo3.generateVideo(body_json, flow_url);
                    if (JSON.stringify(result).includes("reCAPTCHA evaluation failed")) {
                        statusTasks.set(taskId, {
                            success: false,
                            code: "processing",
                            message: `Task is being step ${attempt}`,
                            userId,
                            userAgent,
                            secChUa,
                        });
                        await new Promise(r => setTimeout(r, 1000));
                        continue;
                    }
                    /* ====== SUCCESS ====== */
                    statusTasks.set(taskId, {
                        success: true,
                        code: "success",
                        message: "successfully",
                        result,
                        userId,
                        userAgent,
                        secChUa,
                    });

                    saveSuccessRequestData({
                        userId,
                        taskId,
                        attempt,
                        flowUrl:flow_url,
                        userAgent,
                        secChUa,
                    });

                    sendCallback(taskId, {
                        taskId,
                        success: true,
                        code: "success",
                        message: "successfully",
                        result
                    });
                    logsData.success += 1;
                    return;
                }

                /* ====== FAIL ALL ====== */
                statusTasks.set(taskId, {
                    success: false,
                    code: "failed",
                    message: "All attempts failed",
                    isRefund: true,
                    userId,
                });

                sendCallback(taskId, {
                    success: false,
                    code: "failed",
                    message: "All attempts failed",
                    isRefund: true
                });
                logsData.error += 1;

            } catch (err) {
                logsData.error += 1;
                statusTasks.set(taskId, {
                    success: false,
                    code: "error",
                    message: err.message,
                    userId,
                });

                sendCallback(taskId, {
                    success: false,
                    code: "error",
                    message: err.message
                });
                throw err;
            } finally {
                clearData(taskId);
            }
        };
        veoQueue.push(createTask);
        restartIndexIfQueueOverflow();
        runVeoQueue();
        return res.status(200).json({
            success: true,
            taskId
        });

    } catch (err) {
        return res.status(500).json({
            success: false,
            message: err.message
        });
    }
};

const TASK_DONE_TTL_MS = 10 * 60 * 1000;

const clearData = (taskId) => {
    const task = statusTasks.get(taskId);
    if (!task) return;

    if (task.__clearing) return;

    task.__clearing = true;

    setTimeout(() => {
        statusTasks.delete(taskId);
    }, TASK_DONE_TTL_MS);
};

const getTaskStatus = async (req, res) => {
    try {
        const { taskId } = req.query;
        if (!taskId) {
            return res.status(400).json({
                success: false,
                message: 'taskId is required'
            });
        }
        const status = statusTasks.get(taskId);
        if (!status) {
            return res.status(404).json({
                success: false,
                message: 'Task not found'
            });
        }
        if (status && !["processing", "queued"].includes(status?.code)) {
            clearData(taskId)
        }
        return res.status(200).json(status);
    }
    catch (error) {
        return res.status(500).json({
            success: false,
            message: 'Server error',
            error: error.message
        });
    }
}

const checkTokenByPass = async (req, res) => {
    try {
        const { browserId, token } = req.body;
        if (browserId) {
            const body_json = {
                "clientContext": {
                    "recaptchaContext": {
                        "token": token,
                        "applicationType": "RECAPTCHA_APPLICATION_TYPE_WEB"
                    },
                    "sessionId": ";1771422879677",
                    "projectId": "c38ca641-c21d-4b63-acc5-1d6a9ccb5e02",
                    "tool": "PINHOLE",
                    "userPaygateTier": "PAYGATE_TIER_NOT_PAID"
                },
                "requests": [{
                    "aspectRatio": "VIDEO_ASPECT_RATIO_LANDSCAPE",
                    "seed": 20587,
                    "textInput": {
                        "prompt": "ăn gì anh mời"
                    },
                    "videoModelKey": "veo_3_1_t2v_fast",
                    "metadata": {
                        "sceneId": "ebf836e3-455f-4acf-b721-5360d1020a79"
                    }
                }]
            }
            const flow_url = "https://aisandbox-pa.googleapis.com/v1/video:batchAsyncGenerateVideoText";
            const setups = await Setup.findOne({
                where: {
                    name: 'API_KEY'
                }
            });

            if (!setups) {
                return res.status(403).json({
                    success: true,
                    code: "captcha",
                    message: 'Captcha Veo hết hạn'
                });
            }
            var veo3 = new veo3Video(setups.value, false);
            const result = await veo3.generateVideo(body_json, flow_url);
            if (JSON.stringify(result).includes("reCAPTCHA")) {
                console.log("reCAPTCHA evaluation failed")
                rejectBrowserIds.add(browserId);
                return res.status(403).json({
                    success: false,
                    code: "captcha",
                    message: 'Browser ID bị từ chối'
                });
            }
            console.log(result)
            return res.status(200).json({
                success: true,
                code: "bypass",
                message: 'Browser ID'
            });
        }
        return res.status(400).json({
            success: false,
            message: 'browserId là bắt buộc'
        });
    } catch (error) {

        return res.status(500).json({
            success: false,
            message: 'Lỗi server',
            error: error.message
        });
    }
};


const getHope = async (req, res) => {
    return res.status(200).json({
        success: true,
        request: numberQuer,
        genvideo: requireGenvideo,
        image: requireImage,
        processing: runningVeoTasks,
        valiVideo: tokenVideoManager.getValidTokenCount(),
        valiImage: tokenImageManager.getValidTokenCount(),
        queue: veoQueue.length,
        countTasks: countTasks,
        logs: logsData,
        runtime: getRuntimeStats(),
    })
}
const rqHope = async () => {
    return {
        success: true,
        request: numberQuer,
        genvideo: requireGenvideo,
        image: requireImage,
        processing: runningVeoTasks,
        valiVideo: tokenVideoManager.getValidTokenCount(),
        valiImage: tokenImageManager.getValidTokenCount(),
        queue: veoQueue.length,
        countTasks: countTasks,
        logs: logsData,
        runtime: getRuntimeStats(),
    }
}
const clearTemplate = async (req, res) => {
    veoQueue = []
    return res.status(200).json({

    })
}

module.exports = {
    addTokenCaptcha,
    payToken,
    getTokenAval,
    createFlow,
    getTaskStatus,
    checkTokenByPass,
    getHope,
    rqHope
};
