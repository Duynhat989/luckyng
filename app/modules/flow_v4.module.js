const fetch = require("node-fetch");
const { v4: uuidv4 } = require("uuid");
const { parseBase64 } = require("../utils/config.veo");

const DEFAULT_IMAGE_MODEL = "BELUGA_THINKING_MED";
const DEFAULT_IMAGE_RATIO = "IMAGE_ASPECT_RATIO_LANDSCAPE";

const IMAGE_THINKING_MODELS = {
    none: "BELUGA",
    low: "BELUGA_THINKING_LOW",
    medium: "BELUGA_THINKING_MED",
    high: "BELUGA_THINKING_HIGH",
};

const ALLOWED_V4_IMAGE_MODELS = new Set([
    "BELUGA_THINKING_MED",
    "BELUGA_THINKING_LOW",
    "BELUGA_THINKING_HIGH",
    "BELUGA",
]);

const IMAGE_MODEL_ALIASES = {
    "🍌 Nano Banana 3": "BELUGA_THINKING_MED",
    "Nano Banana 3": "BELUGA_THINKING_MED",
    "🍌 Nano Banana": "BELUGA",
    "Nano Banana": "BELUGA",
};

const IMAGE_ASPECT_RATIO_ENUM = {
    "1:1": "IMAGE_ASPECT_RATIO_SQUARE",
    "16:9": "IMAGE_ASPECT_RATIO_LANDSCAPE",
    "9:16": "IMAGE_ASPECT_RATIO_PORTRAIT",
    "4:3": "IMAGE_ASPECT_RATIO_LANDSCAPE_FOUR_THREE",
    "3:4": "IMAGE_ASPECT_RATIO_PORTRAIT_THREE_FOUR",
    "3:2": "IMAGE_ASPECT_RATIO_LANDSCAPE_THREE_TWO",
    "2:3": "IMAGE_ASPECT_RATIO_PORTRAIT_TWO_THREE",
    "4:5": "IMAGE_ASPECT_RATIO_PORTRAIT_FOUR_FIVE",
    "5:4": "IMAGE_ASPECT_RATIO_LANDSCAPE_FIVE_FOUR",
    "21:9": "IMAGE_ASPECT_RATIO_ULTRAWIDE",
    "1:4": "IMAGE_ASPECT_RATIO_TALL_ONE_FOUR",
    "4:1": "IMAGE_ASPECT_RATIO_WIDE_FOUR_ONE",
    "1:8": "IMAGE_ASPECT_RATIO_TALL_ONE_EIGHT",
    "8:1": "IMAGE_ASPECT_RATIO_WIDE_EIGHT_ONE",
};

const resolveAspectRatio = (value) => {
    const raw = String(value || "").trim();
    if (!raw) return DEFAULT_IMAGE_RATIO;
    if (IMAGE_ASPECT_RATIO_ENUM[raw]) return IMAGE_ASPECT_RATIO_ENUM[raw];
    return raw;
};

const resolveImageModel = (imageModel, thinkingLevel) => {
    const level = String(thinkingLevel || "").trim().toLowerCase();
    if (level && IMAGE_THINKING_MODELS[level]) {
        return IMAGE_THINKING_MODELS[level];
    }
    const raw = String(imageModel || "").trim();
    if (!raw) return DEFAULT_IMAGE_MODEL;
    return IMAGE_MODEL_ALIASES[raw] || raw;
};

class FlowAPIv4 {
    constructor({ ACCESS_TOKEN, NANO_KEY, projectId, baseNANO }) {
        this.ACCESS_TOKEN = ACCESS_TOKEN;
        this.NANO_KEY = NANO_KEY;
        this.projectId = projectId || uuidv4();
        this.baseURL = "https://aisandbox-pa.googleapis.com/v1/";
        const envBaseNano = String(process.env.BASE_NANO || "").trim();
        const rawBaseNano = baseNANO || envBaseNano || "http://localhost:2053/api/fix/";
        this.baseNANO = rawBaseNano.endsWith("/") ? rawBaseNano : `${rawBaseNano}/`;
    }

    _getBaseHeaders() {
        return {
            authorization: `Bearer ${this.ACCESS_TOKEN}`,
            "content-type": "application/json",
            origin: "https://labs.google",
            referer: "https://labs.google/",
            "user-agent":
                "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36",
            priority: "u=1, i",
            "sec-ch-ua": `"Google Chrome";v="149", "Chromium";v="149", "Not)A;Brand";v="24"`,
            "sec-ch-ua-mobile": "?0",
            "sec-ch-ua-platform": `"Windows"`,
            "sec-fetch-dest": "empty",
            "sec-fetch-mode": "cors",
            "sec-fetch-site": "cross-site",
            "x-browser-channel": "stable",
            "x-browser-year": "2026",
        };
    }

    async _request(path, options = {}) {
        const res = await fetch(`${this.baseURL}${path}`, {
            ...options,
            headers: {
                ...this._getBaseHeaders(),
                ...(options.headers || {}),
            },
        });

        const text = await res.text();
        try {
            return JSON.parse(text);
        } catch {
            return text;
        }
    }

    async _requestNANO(baseRequest) {
        const payload = {
            flow_url: baseRequest.url,
            flow_auth_token: this.ACCESS_TOKEN,
            body_json: baseRequest.body,
        };
        if (typeof this.enterpriseCall === "function") {
            return this.enterpriseCall(payload);
        }
        const res = await fetch(`${this.baseNANO}create-flow`, {
            method: "POST",
            headers: {
                authorization: `Bearer ${this.NANO_KEY}`,
                "content-type": "application/json",
            },
            body: JSON.stringify(payload),
        });

        const text = await res.text();
        try {
            return JSON.parse(text);
        } catch {
            return text;
        }
    }

    async _getRequestNANO(taskId) {
        if (typeof this.enterpriseStatus === "function") {
            return this.enterpriseStatus(taskId);
        }
        const res = await fetch(`${this.baseNANO}task-status?taskId=${taskId}`, {
            method: "GET",
            headers: {
                authorization: `Bearer ${this.NANO_KEY}`,
                "content-type": "application/json",
            },
        });

        const text = await res.text();
        try {
            return JSON.parse(text);
        } catch {
            return text;
        }
    }

    async uploadImage(base64String) {
        const { mimeType, base64, fileName } = parseBase64(base64String);
        return this._request("flow/uploadImage", {
            method: "POST",
            body: JSON.stringify({
                clientContext: {
                    projectId: this.projectId,
                    tool: "PINHOLE",
                },
                imageBytes: base64,
                isUserUploaded: true,
                isHidden: false,
                mimeType,
                fileName,
            }),
        });
    }

    async generateImage({
        promptText,
        imageInputs = [],
        imageModel = DEFAULT_IMAGE_MODEL,
        thinkingLevel,
        aspectRatio = DEFAULT_IMAGE_RATIO,
        seed,
    }) {
        const sessionId = ";" + Date.now();
        const resolvedModel = resolveImageModel(imageModel, thinkingLevel);
        const resolvedRatio = resolveAspectRatio(aspectRatio);
        const resolvedSeed =
            seed !== undefined && seed !== null && Number.isFinite(Number(seed))
                ? Number(seed)
                : Math.floor(100000 + Math.random() * 900000);

        const baseRequest = {
            clientContext: {
                recaptchaContext: {
                    token: "",
                    applicationType: "RECAPTCHA_APPLICATION_TYPE_WEB",
                },
                projectId: this.projectId,
                tool: "PINHOLE",
                sessionId,
            },
            imageModelName: resolvedModel,
            imageAspectRatio: resolvedRatio,
            structuredPrompt: {
                parts: [{ text: promptText }],
            },
            seed: resolvedSeed,
            imageInputs,
        };

        const baseBody = {
            mediaGenerationContext: {
                batchId: uuidv4(),
            },
            clientContext: {
                projectId: this.projectId,
                tool: "PINHOLE",
                userPaygateTier: "PAYGATE_TIER_TWO",
                sessionId,
                recaptchaContext: {
                    token: "",
                    applicationType: "RECAPTCHA_APPLICATION_TYPE_WEB",
                },
            },
            requests: [baseRequest],
            useNewMedia: true,
        };

        return {
            url: `${this.baseURL}projects/${this.projectId}/flowMedia:batchGenerateImages`,
            body: baseBody,
            resolvedModel,
            resolvedRatio,
        };
    }

    async decomposeImageLayers({ mediaId, prompt }) {
        const sessionId = ";" + Date.now();
        const cleanMediaId = String(mediaId || "").replace(/^media\//i, "").trim();

        const body = {
            clientContext: {
                recaptchaContext: {
                    token: "",
                    applicationType: "RECAPTCHA_APPLICATION_TYPE_WEB",
                },
                projectId: this.projectId,
                tool: "PINHOLE",
                userPaygateTier: "PAYGATE_TIER_TWO",
                sessionId,
            },
            mediaId: cleanMediaId,
            ...(prompt ? { prompt: String(prompt) } : {}),
        };

        return {
            url: `${this.baseURL}projects/${this.projectId}/flowMedia:decomposeImageLayers`,
            body,
        };
    }

    async upscaleImage({ mediaId, targetResolution = "RESOLUTION_2K" }) {
        const sessionId = ";" + Date.now();
        const rawRes = String(targetResolution || "RESOLUTION_2K").trim().toUpperCase();
        const normalizedRes = rawRes.startsWith("RESOLUTION_") ? rawRes : `RESOLUTION_${rawRes}`;
        return {
            url: `${this.baseURL}flow/upsampleImage`,
            body: {
                mediaId,
                targetResolution: `UPSAMPLE_IMAGE_${normalizedRes}`,
                clientContext: {
                    recaptchaContext: {
                        token: "",
                        applicationType: "RECAPTCHA_APPLICATION_TYPE_WEB",
                    },
                    projectId: this.projectId,
                    tool: "PINHOLE",
                    userPaygateTier: "PAYGATE_TIER_TWO",
                    sessionId,
                },
            },
        };
    }
}

module.exports = {
    FlowAPIv4,
    DEFAULT_IMAGE_MODEL,
    DEFAULT_IMAGE_RATIO,
    ALLOWED_V4_IMAGE_MODELS,
    IMAGE_THINKING_MODELS,
    IMAGE_ASPECT_RATIO_ENUM,
    resolveAspectRatio,
    resolveImageModel,
};
