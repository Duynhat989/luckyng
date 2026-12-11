const { v4: uuidv4 } = require("uuid");
const {
    FlowAPIv4,
    DEFAULT_IMAGE_MODEL,
    DEFAULT_IMAGE_RATIO,
    ALLOWED_V4_IMAGE_MODELS,
    resolveAspectRatio,
    resolveImageModel,
} = require("../modules/flow_v4.module");
const { sendCallback } = require("../modules/web_hook.module");
const { sleep } = require("../utils/config.veo");
const veo = require("./veoController.js");

const statusTasks = new Map();
const taskMeta = new Map();

const TASK_TTL_MS = 20 * 60 * 1000;
const NANO_POLL_INTERVAL_MS = 5000;
const NANO_POLL_MAX_IMAGE = 120;
const MAX_REFERENCE_IMAGES = 14;

const clearTimeOut = (taskId) => {
    setTimeout(() => {
        statusTasks.delete(taskId);
        taskMeta.delete(taskId);
        console.log(`[API v4] Task ${taskId} đã bị xoá sau ${TASK_TTL_MS / 60000} phút`);
    }, TASK_TTL_MS);
};

const setProcessing = (taskId, message = "Task is being processed") => {
    statusTasks.set(taskId, { success: false, code: "processing", message });
};

const normalizeTaskStatus = (status) => {
    if (!status || typeof status !== "object") {
        return {
            success: false,
            code: "error",
            message: "Unknown error",
            data: status,
        };
    }
    if (status.code === "processing" || status.code === "success" || status.code === "error") {
        return status;
    }
    if (status.success === true || status.message === "successfully") {
        return { ...status, success: true, code: "success" };
    }
    return { ...status, success: false, code: "error" };
};

const setTask = (taskId, payload) => {
    const normalized = normalizeTaskStatus(payload);
    statusTasks.set(taskId, normalized);
    const meta = taskMeta.get(taskId);
    if (meta && normalized.code === "success") {
        meta.enterprise?.onDone?.(taskId);
        sendCallback(taskId, normalized).catch((err) =>
            console.error(`Webhook error [${taskId}]:`, err)
        );
    } else if (meta && normalized.code === "error") {
        meta.enterprise?.onRefund?.();
        sendCallback(taskId, normalized).catch((err) =>
            console.error(`Webhook error [${taskId}]:`, err)
        );
    }
};

const initTask = (taskId, userId, enterprise = null) => {
    taskMeta.set(taskId, { userId, enterprise });
    setProcessing(taskId);
};

const invokeJson = (handler, req) =>
    new Promise((resolve, reject) => {
        let done = false;
        const res = {
            statusCode: 200,
            headersSent: false,
            status(code) {
                this.statusCode = code;
                return this;
            },
            json(body) {
                this.headersSent = true;
                if (!done) {
                    done = true;
                    resolve(body);
                }
                return this;
            },
        };
        Promise.resolve(handler(req, res)).catch((error) => {
            if (!done) reject(error);
        });
    });

const attachEnterpriseTransport = (flow, enterprise, user) => {
    const nested = {
        taskId: enterprise.taskId,
        endpointKey: enterprise.endpointKey,
        dailyRemaining: enterprise.dailyRemaining,
        dailyUsed: enterprise.dailyUsed,
        dailyQuota: enterprise.dailyQuota,
        hold: true,
        nested: true,
        bindTask() {},
        onDone() {},
        onRefund() {
            return enterprise.onRefund?.();
        },
    };
    flow.enterpriseCall = (payload) =>
        invokeJson(veo.createVideoFlow, {
            user,
            enterprise: nested,
            body: payload,
            query: {},
        });
    flow.enterpriseStatus = (taskId) =>
        invokeJson(veo.getTaskStatus, {
            user,
            enterprise: nested,
            body: {},
            query: { taskId },
        });
};

const createFlow = (accessToken, nanoToken, projectId, sourceReq) => {
    const flow = new FlowAPIv4({
        ACCESS_TOKEN: accessToken,
        NANO_KEY: nanoToken,
        projectId,
    });
    if (sourceReq?.enterprise && !sourceReq.enterprise.nested) {
        attachEnterpriseTransport(flow, sourceReq.enterprise, sourceReq.user);
    }
    return flow;
};

const pollNanoTask = async (flow, nanoTaskId, maxAttempts, taskId = "") => {
    for (let i = 0; i < maxAttempts; i++) {
        await sleep(NANO_POLL_INTERVAL_MS);
        const result = await flow._getRequestNANO(nanoTaskId);
        if (result?.code !== "processing") {
            return result;
        }
        setProcessing(taskId, `Task is being processed [${JSON.stringify(result)}]`);
    }
    return null;
};

const uploadReferenceImages = async (flow, imageUrls = [], referenceImageMediaIds = [], taskId) => {
    const imageInputs = [];

    for (const rawId of referenceImageMediaIds) {
        const cleanId = String(rawId || "").replace(/^media\//i, "").trim();
        if (cleanId) {
            imageInputs.push({
                imageInputType: "IMAGE_INPUT_TYPE_REFERENCE",
                name: cleanId,
            });
        }
    }

    if (imageUrls.length > 0) {
        try {
            const uploads = await Promise.all(
                imageUrls.map(async (imageUrl) => {
                    const imgUpload = await flow.uploadImage(imageUrl);
                    const uploadedName =
                        imgUpload?.media?.name || imgUpload?.mediaGenerationId?.mediaGenerationId;
                    if (!uploadedName) {
                        throw { error: "Upload error", data: imgUpload };
                    }
                    return {
                        imageInputType: "IMAGE_INPUT_TYPE_REFERENCE",
                        name: uploadedName,
                    };
                })
            );
            imageInputs.push(...uploads);
        } catch (err) {
            setTask(taskId, {
                success: false,
                code: "error",
                message: "Upload error",
                data: err.data || err,
            });
            return null;
        }
    }

    return imageInputs;
};

const runBackground = (taskId, fn, sourceReq) => {
    (async () => {
        try {
            if (sourceReq?.enterprise?.waitSlot) await sourceReq.enterprise.waitSlot();
            await fn();
        } catch (err) {
            console.error("[API v4] Background task error:", err);
            setTask(taskId, {
                success: false,
                code: "error",
                message: err.message || "Background task error",
                data: err,
            });
        }
    })();
};

const acceptTask = (res, taskId) => res.status(200).json({ success: true, taskId });

const serverError = (res, error) =>
    res.status(500).json({
        success: false,
        message: "Lỗi server",
        error: error.message,
    });

// ---------------------------------------------------------------------------
// Image Generation (Nano Banana 3 - BELUGA_THINKING_MED)
// ---------------------------------------------------------------------------

const imageFlow = async (req, res) => {
    const {
        accessToken,
        promptText,
        prompt,
        imageUrls = [],
        referenceImageMediaIds = [],
        ratio: ratioKey = DEFAULT_IMAGE_RATIO,
        aspectRatio: aspectRatioKey,
        imageModel = DEFAULT_IMAGE_MODEL,
        thinkingLevel,
        projectId,
        seed,
    } = req.body;

    const finalPrompt = promptText || prompt;
    if (!accessToken || !finalPrompt) {
        return res.status(400).json({
            success: false,
            error: "invalid_params accessToken or promptText",
        });
    }

    if (!Array.isArray(imageUrls) || !Array.isArray(referenceImageMediaIds)) {
        return res.status(400).json({
            success: false,
            error: "imageUrls and referenceImageMediaIds must be arrays",
        });
    }

    if (imageUrls.length + referenceImageMediaIds.length > MAX_REFERENCE_IMAGES) {
        return res.status(400).json({
            success: false,
            error: `Tối đa ${MAX_REFERENCE_IMAGES} ảnh tham chiếu`,
        });
    }

    const taskId = uuidv4();
    const aspectRatio = resolveAspectRatio(aspectRatioKey || ratioKey);
    const resolvedImageModel = resolveImageModel(imageModel, thinkingLevel);
    if (!ALLOWED_V4_IMAGE_MODELS.has(resolvedImageModel)) {
        return res.status(400).json({
            success: false,
            error: `API v4 chỉ hỗ trợ BELUGA_THINKING_MED, BELUGA_THINKING_LOW, BELUGA_THINKING_HIGH, BELUGA. Model khác vui lòng dùng /api/v3.`,
        });
    }

    try {
        const nanoToken = req.user.token;
        initTask(taskId, req.user.id, req.enterprise);
        if (req.enterprise) req.enterprise.taskId = taskId;
        if (req.enterprise?.bindTask) req.enterprise.bindTask(taskId);

        runBackground(
            taskId,
            async () => {
                const flow = createFlow(accessToken, nanoToken, projectId, req);
                const imageInputs = await uploadReferenceImages(
                    flow,
                    imageUrls,
                    referenceImageMediaIds,
                    taskId
                );
                if (!imageInputs) return;

                const imgBody = await flow.generateImage({
                    promptText: finalPrompt,
                    imageInputs,
                    imageModel: resolvedImageModel,
                    thinkingLevel,
                    aspectRatio,
                    seed,
                });

                const nanoFlow = await flow._requestNANO(imgBody);
                if (!nanoFlow?.success) {
                    setTask(taskId, {
                        success: false,
                        code: "error",
                        message: "Create nanoai error",
                        data: nanoFlow,
                    });
                    return;
                }

                const getNano = await pollNanoTask(flow, nanoFlow.taskId, NANO_POLL_MAX_IMAGE, taskId);
                if (!getNano) {
                    setTask(taskId, {
                        success: false,
                        code: "error",
                        message: "Timeout processing image",
                    });
                    return;
                }

                if (getNano.message === "successfully") {
                    const medias = getNano?.result?.media;
                    if (medias?.length > 0) {
                        const firstMedia = medias[0];
                        setTask(taskId, {
                            success: true,
                            code: "success",
                            message: "Gen image success",
                            data: {
                                mediaId: firstMedia?.name,
                                projectId: getNano?.result?.workflows?.[0]?.name || flow.projectId,
                                fifeUrl:
                                    firstMedia?.image?.generatedImage?.fifeUrl ||
                                    firstMedia?.image?.fifeUrl ||
                                    firstMedia?.fifeUrl,
                                encodedImage:
                                    firstMedia?.image?.generatedImage?.encodedImage ||
                                    firstMedia?.image?.encodedImage,
                                mimeType: firstMedia?.image?.mimeType || "image/jpeg",
                                aspectRatio,
                                imageModel: resolvedImageModel,
                            },
                        });
                    } else {
                        setTask(taskId, {
                            success: false,
                            code: "error",
                            message: "Gen image error",
                            data: getNano?.result,
                        });
                    }
                } else {
                    if (getNano?.result?.error || getNano?.result?.success === false) {
                    setTask(taskId, {
                        success: false,
                        code: "error",
                        message: getNano?.result?.error?.message || "Upscale image error",
                        data: getNano?.result,
                    });
                    return;
                }

                setTask(taskId, getNano);
                }
            },
            req
        );

        return acceptTask(res, taskId);
    } catch (error) {
        return serverError(res, error);
    } finally {
        clearTimeOut(taskId);
    }
};

// ---------------------------------------------------------------------------
// Image Layers Decomposition (Tách layout - Nano Banana 3)
// ---------------------------------------------------------------------------

const normalizeLayerItem = (layer) => {
    const rawId = layer?.mediaId || layer?.name || layer?.mediaGenerationId?.mediaGenerationId || "";
    const mediaId = String(rawId).replace(/^media\//i, "");
    const base64 = layer?.base64 || layer?.image?.encodedImage || layer?.image?.generatedImage?.encodedImage;
    const fifeUrl = layer?.fifeUrl || layer?.url || layer?.image?.fifeUrl || layer?.image?.generatedImage?.fifeUrl;
    const mimeType = layer?.mimeType || layer?.image?.mimeType || "image/png";

    return {
        mediaId,
        mimeType,
        ...(fifeUrl ? { fifeUrl } : {}),
        ...(base64 ? { base64 } : {}),
        ...(layer?.displayName ? { displayName: layer.displayName } : {}),
    };
};

const decomposeImageLayers = async (req, res) => {
    const { accessToken, mediaId, projectId, prompt, ratio: ratioKey = DEFAULT_IMAGE_RATIO } = req.body;

    if (!accessToken || !mediaId) {
        return res.status(400).json({
            success: false,
            error: "invalid_params accessToken or mediaId",
        });
    }

    const taskId = uuidv4();
    const cleanMediaId = String(mediaId).replace(/^media\//i, "").trim();
    const aspectRatio = resolveAspectRatio(ratioKey);

    try {
        const nanoToken = req.user.token;
        initTask(taskId, req.user.id, req.enterprise);
        if (req.enterprise) req.enterprise.taskId = taskId;
        if (req.enterprise?.bindTask) req.enterprise.bindTask(taskId);

        runBackground(
            taskId,
            async () => {
                const flow = createFlow(accessToken, nanoToken, projectId, req);
                const imageInputs = [
                    {
                        imageInputType: "IMAGE_INPUT_TYPE_REFERENCE",
                        name: cleanMediaId,
                    },
                ];

                const customHint = prompt ? ` (${String(prompt).trim()})` : "";
                const layerSpecs = [
                    {
                        displayName: "Nền (Background)",
                        promptText: `Extract only the clean background environment without the main subject or foreground objects${customHint}. Keep exact same composition, colors, and lighting.`,
                    },
                    {
                        displayName: "Vật thể chính (Foreground)",
                        promptText: `Isolate only the main foreground subject from the reference image on a clean pure white background${customHint}. Keep exact appearance, pose, clothing, and details.`,
                    },
                ];

                const results = await Promise.all(
                    layerSpecs.map(async (spec) => {
                        const imgBody = await flow.generateImage({
                            promptText: spec.promptText,
                            imageInputs,
                            imageModel: DEFAULT_IMAGE_MODEL,
                            aspectRatio,
                        });
                        const nanoFlow = await flow._requestNANO(imgBody);
                        if (!nanoFlow?.success) {
                            return { error: nanoFlow };
                        }
                        const getNano = await pollNanoTask(flow, nanoFlow.taskId, NANO_POLL_MAX_IMAGE, taskId);
                        if (!getNano) {
                            return { error: "Timeout processing layer" };
                        }
                        if (getNano?.result?.success === false || getNano?.result?.error) {
                            return { error: getNano.result.error || getNano.result };
                        }
                        const firstMedia = getNano?.result?.media?.[0];
                        if (!firstMedia) {
                            return { error: getNano?.result || "No media returned" };
                        }
                        return {
                            layer: {
                                ...normalizeLayerItem(firstMedia),
                                displayName: spec.displayName,
                            },
                            workflowId: getNano?.result?.workflows?.[0]?.name || null,
                        };
                    })
                );

                const layers = results.filter((r) => r.layer).map((r) => r.layer);
                if (layers.length > 0) {
                    const workflowId = results.find((r) => r.workflowId)?.workflowId || null;
                    setTask(taskId, {
                        success: true,
                        code: "success",
                        message: "Decompose image layers success",
                        data: {
                            layers,
                            workflowId,
                            collectionId: null,
                            projectId: flow.projectId,
                        },
                    });
                } else {
                    const firstErr = results.find((r) => r.error)?.error;
                    setTask(taskId, {
                        success: false,
                        code: "error",
                        message: typeof firstErr === "string" ? firstErr : "Decompose image layers failed",
                        data: results.map((r) => r.error).filter(Boolean),
                    });
                }
            },
            req
        );

        return acceptTask(res, taskId);
    } catch (error) {
        return serverError(res, error);
    } finally {
        clearTimeOut(taskId);
    }
};

// ---------------------------------------------------------------------------
// Image Edit & Region Edit (Nano Banana 3 - BELUGA_THINKING_MED)
// ---------------------------------------------------------------------------

const editImageFlow = async (req, res) => {
    const {
        accessToken,
        promptText,
        prompt,
        mediaId,
        imageUrl,
        maskImageUrl,
        imageUrls = [],
        referenceImageMediaIds = [],
        ratio: ratioKey = DEFAULT_IMAGE_RATIO,
        aspectRatio: aspectRatioKey,
        imageModel = DEFAULT_IMAGE_MODEL,
        thinkingLevel,
        projectId,
        seed,
    } = req.body;

    const finalPrompt = promptText || prompt;
    if (!accessToken || !finalPrompt) {
        return res.status(400).json({
            success: false,
            error: "invalid_params accessToken or promptText",
        });
    }

    const allMediaIds = [
        ...(mediaId ? [mediaId] : []),
        ...(Array.isArray(referenceImageMediaIds) ? referenceImageMediaIds : []),
    ];
    const allImageUrls = [
        ...(imageUrl ? [imageUrl] : []),
        ...(maskImageUrl ? [maskImageUrl] : []),
        ...(Array.isArray(imageUrls) ? imageUrls : []),
    ];

    if (allMediaIds.length === 0 && allImageUrls.length === 0) {
        return res.status(400).json({
            success: false,
            error: "Cần ít nhất mediaId, imageUrl hoặc imageUrls để chỉnh sửa ảnh",
        });
    }

    if (allMediaIds.length + allImageUrls.length > MAX_REFERENCE_IMAGES) {
        return res.status(400).json({
            success: false,
            error: `Tối đa ${MAX_REFERENCE_IMAGES} ảnh tham chiếu`,
        });
    }

    const taskId = uuidv4();
    const aspectRatio = resolveAspectRatio(aspectRatioKey || ratioKey);
    const resolvedImageModel = resolveImageModel(imageModel, thinkingLevel);
    if (!ALLOWED_V4_IMAGE_MODELS.has(resolvedImageModel)) {
        return res.status(400).json({
            success: false,
            error: `API v4 chỉ hỗ trợ BELUGA_THINKING_MED, BELUGA_THINKING_LOW, BELUGA_THINKING_HIGH, BELUGA. Model khác vui lòng dùng /api/v3.`,
        });
    }

    try {
        const nanoToken = req.user.token;
        initTask(taskId, req.user.id, req.enterprise);
        if (req.enterprise) req.enterprise.taskId = taskId;
        if (req.enterprise?.bindTask) req.enterprise.bindTask(taskId);

        runBackground(
            taskId,
            async () => {
                const flow = createFlow(accessToken, nanoToken, projectId, req);
                const imageInputs = await uploadReferenceImages(
                    flow,
                    allImageUrls,
                    allMediaIds,
                    taskId
                );
                if (!imageInputs) return;

                const imgBody = await flow.generateImage({
                    promptText: finalPrompt,
                    imageInputs,
                    imageModel: resolvedImageModel,
                    thinkingLevel,
                    aspectRatio,
                    seed,
                });

                const nanoFlow = await flow._requestNANO(imgBody);
                if (!nanoFlow?.success) {
                    setTask(taskId, {
                        success: false,
                        code: "error",
                        message: "Edit image error",
                        data: nanoFlow,
                    });
                    return;
                }

                const getNano = await pollNanoTask(flow, nanoFlow.taskId, NANO_POLL_MAX_IMAGE, taskId);
                if (!getNano) {
                    setTask(taskId, {
                        success: false,
                        code: "error",
                        message: "Timeout processing edit image",
                    });
                    return;
                }

                if (getNano.message === "successfully") {
                    const medias = getNano?.result?.media;
                    if (medias?.length > 0) {
                        const firstMedia = medias[0];
                        setTask(taskId, {
                            success: true,
                            code: "success",
                            message: "Edit image success",
                            data: {
                                mediaId: firstMedia?.name,
                                projectId: getNano?.result?.workflows?.[0]?.name || flow.projectId,
                                fifeUrl:
                                    firstMedia?.image?.generatedImage?.fifeUrl ||
                                    firstMedia?.image?.fifeUrl ||
                                    firstMedia?.fifeUrl,
                                encodedImage:
                                    firstMedia?.image?.generatedImage?.encodedImage ||
                                    firstMedia?.image?.encodedImage,
                                mimeType: firstMedia?.image?.mimeType || "image/jpeg",
                                aspectRatio,
                                imageModel: resolvedImageModel,
                            },
                        });
                    } else {
                        setTask(taskId, {
                            success: false,
                            code: "error",
                            message: "Edit image error",
                            data: getNano?.result,
                        });
                    }
                } else {
                    if (getNano?.result?.error || getNano?.result?.success === false) {
                    setTask(taskId, {
                        success: false,
                        code: "error",
                        message: getNano?.result?.error?.message || "Upscale image error",
                        data: getNano?.result,
                    });
                    return;
                }

                setTask(taskId, getNano);
                }
            },
            req
        );

        return acceptTask(res, taskId);
    } catch (error) {
        return serverError(res, error);
    } finally {
        clearTimeOut(taskId);
    }
};

// ---------------------------------------------------------------------------
// Image Upscale
// ---------------------------------------------------------------------------

const upscaleImageFlow = async (req, res) => {
    const {
        accessToken,
        mediaId,
        projectId,
        targetResolution = "RESOLUTION_2K",
    } = req.body;

    if (!accessToken || !mediaId || !projectId) {
        return res.status(400).json({
            success: false,
            error: "invalid_params accessToken, mediaId or projectId",
        });
    }

    const taskId = uuidv4();

    try {
        const nanoToken = req.user.token;
        initTask(taskId, req.user.id, req.enterprise);
        if (req.enterprise) req.enterprise.taskId = taskId;
        if (req.enterprise?.bindTask) req.enterprise.bindTask(taskId);

        runBackground(
            taskId,
            async () => {
                const flow = createFlow(accessToken, nanoToken, projectId, req);
                const imgBody = await flow.upscaleImage({ mediaId, targetResolution });
                const nanoFlow = await flow._requestNANO(imgBody);

                if (!nanoFlow?.success) {
                    setTask(taskId, {
                        success: false,
                        code: "error",
                        message: "Create nanoai error",
                        data: nanoFlow,
                    });
                    return;
                }

                const getNano = await pollNanoTask(flow, nanoFlow.taskId, NANO_POLL_MAX_IMAGE, taskId);
                if (!getNano) {
                    setTask(taskId, {
                        success: false,
                        code: "error",
                        message: "Timeout processing upscale image",
                    });
                    return;
                }

                if (getNano?.result?.error || getNano?.result?.success === false) {
                    setTask(taskId, {
                        success: false,
                        code: "error",
                        message: getNano?.result?.error?.message || "Upscale image error",
                        data: getNano?.result,
                    });
                    return;
                }

                setTask(taskId, getNano);
            },
            req
        );

        return acceptTask(res, taskId);
    } catch (error) {
        return serverError(res, error);
    } finally {
        clearTimeOut(taskId);
    }
};

// ---------------------------------------------------------------------------
// Task Status
// ---------------------------------------------------------------------------

const getTask = async (req, res) => {
    const { taskId } = req.query;
    const status = statusTasks.get(taskId);

    if (!status) {
        return res.status(404).json({
            success: false,
            code: "error",
            message: "Task not found or expired",
        });
    }

    return res.status(200).json(status);
};

module.exports = {
    imageFlow,
    editImageFlow,
    decomposeImageLayers,
    upscaleImageFlow,
    getTask,
};
