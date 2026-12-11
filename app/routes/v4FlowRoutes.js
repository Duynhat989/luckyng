const express = require("express");
const router = express.Router();
const apiv4Controller = require("../controllers/apiv4Controller.js");
const authV3ApiKey = require("../middlewares/authV3ApiKey.js");
const createRateLimiter = require("../middlewares/rateLimiter.js");

const rateLimiter = createRateLimiter(1000, 15);
const authKey = authV3ApiKey([1, 3], { countUsage: true });

// Tạo ảnh bằng Nano Banana 3 (BELUGA_THINKING_MED)
router.post("/images/create", authKey, rateLimiter, apiv4Controller.imageFlow);

// Chỉnh sửa ảnh / sửa theo vùng (Nano Banana 3)
router.post("/images/edit", authKey, rateLimiter, apiv4Controller.editImageFlow);

// Tách các lớp layout của ảnh (flowMedia:decomposeImageLayers)
router.post("/images/layers", authKey, rateLimiter, apiv4Controller.decomposeImageLayers);

// Upscale ảnh
router.post("/images/upscale", authKey, rateLimiter, apiv4Controller.upscaleImageFlow);

// Kiểm tra trạng thái task
router.get("/task", apiv4Controller.getTask);

module.exports = router;
