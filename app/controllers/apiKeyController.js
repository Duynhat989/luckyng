const crypto = require("crypto");
const XLSX = require("xlsx");
const { Op, fn, col } = require("sequelize");
const { ApiKey, ApiKeyDailyUsage, User, RequestData, V3TaskResult } = require("../models");
const { getTodayInVietnam } = require("../utils/date");
const { dbQueue } = require("../utils/dbQueue");
const {
  invalidateAllKeyCache,
  invalidateKeyCache,
  scheduleFlushUsageNow,
  getLiveUsageCount,
} = require("../services/apiKeyRuntime.service");

const V3_EXPORT_MAX_ROWS = 50000;

function buildV3ResultsWhere(query = {}) {
  const today = getTodayInVietnam();
  const dateFrom = query.from || today;
  const dateTo = query.to || today;
  const where = {
    createdAt: {
      [Op.between]: [
        new Date(`${dateFrom}T00:00:00+07:00`),
        new Date(`${dateTo}T23:59:59.999+07:00`),
      ],
    },
  };

  const statusFilter = String(query.status || "").trim().toLowerCase();
  if (["success", "failed", "error"].includes(statusFilter)) {
    where.status = statusFilter;
  }

  const mediaTypeFilter = String(query.mediaType || "").trim().toLowerCase();
  if (["image", "video"].includes(mediaTypeFilter)) {
    where.mediaType = mediaTypeFilter;
  }

  const keyId = parseInt(query.apiKeyId, 10);
  if (Number.isFinite(keyId) && keyId > 0) {
    where.apiKeyId = keyId;
  }

  return {
    where,
    dateFrom,
    dateTo,
    statusFilter: statusFilter || null,
    mediaTypeFilter: mediaTypeFilter || null,
    keyId: Number.isFinite(keyId) && keyId > 0 ? keyId : null,
  };
}

function parseV3ResultFields(raw) {
  let obj = raw;
  if (typeof raw === "string") {
    try {
      obj = JSON.parse(raw);
    } catch (_e) {
      return { message: String(raw), mediaUrl: "", resultJson: String(raw) };
    }
  }
  if (!obj || typeof obj !== "object") {
    return { message: "", mediaUrl: "", resultJson: String(raw ?? "") };
  }
  const data = obj.data || obj.result || {};
  const mediaUrl =
    data.mediaUrl ||
    data.fifeUrl ||
    data.imageUrl ||
    data.videoUrl ||
    data.url ||
    "";
  const message = obj.message || obj.error || data.message || "";
  let resultJson = "";
  try {
    resultJson = JSON.stringify(obj);
  } catch (_e) {
    resultJson = String(raw ?? "");
  }
  return { message, mediaUrl, resultJson };
}

const STATUS_ON = 1;
const STATUS_OFF = 2;

function getMaxRequestPerDay() {
  const n = parseInt(process.env.MAX_REQUEST_PER_DAY, 10);
  return Number.isFinite(n) && n > 0 ? n : 150000;
}

async function sumAllDailyLimits(excludeKeyId = null) {
  return dbQueue.add(async () => {
    const where = excludeKeyId ? { id: { [Op.ne]: excludeKeyId } } : {};
    const total = await ApiKey.sum("dailyLimit", { where });
    return total || 0;
  });
}

async function validateTotalDailyLimit(newLimit, excludeKeyId = null) {
  const max = getMaxRequestPerDay();
  const othersSum = await sumAllDailyLimits(excludeKeyId);
  const projected = othersSum + newLimit;
  if (projected > max) {
    return {
      valid: false,
      max,
      othersSum,
      projected,
      remaining: Math.max(0, max - othersSum),
    };
  }
  return { valid: true, max, othersSum, remaining: max - projected };
}

function generateKeyValue() {
  return `lnk_${crypto.randomBytes(24).toString("hex")}`;
}

async function getQuotaPayload() {
  const max = getMaxRequestPerDay();
  const allocated = await sumAllDailyLimits();
  return {
    maxPerDay: max,
    allocated,
    remaining: Math.max(0, max - allocated),
  };
}

exports.create = async (req, res) => {
  try {
    const { label, dailyLimit = 1000 } = req.body;
    const uid = req.user.id;

    const user = await User.findByPk(uid);
    if (!user) {
      return res.status(404).json({ success: false, message: "User not found" });
    }

    const limit = Math.max(1, parseInt(dailyLimit, 10) || 1000);
    const check = await validateTotalDailyLimit(limit);
    if (!check.valid) {
      return res.status(400).json({
        success: false,
        message: `Tổng giới hạn/ngày của tất cả key không được vượt ${check.max.toLocaleString("vi-VN")}`,
        quota: {
          maxPerDay: check.max,
          allocated: check.othersSum,
          remaining: check.remaining,
          requested: limit,
        },
      });
    }

    const keyValue = generateKeyValue();

    const row = await dbQueue.add(() =>
      ApiKey.create({
        userId: uid,
        label: label || `API key ${new Date().toISOString().slice(0, 10)}`,
        keyValue,
        dailyLimit: limit,
        status: STATUS_ON,
      })
    );
    invalidateAllKeyCache();

    return res.status(201).json({
      success: true,
      data: {
        id: row.id,
        label: row.label,
        keyValue: row.keyValue,
        userId: row.userId,
        dailyLimit: row.dailyLimit,
        status: row.status,
        user: { id: user.id, name: user.name, email: user.email },
      },
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
};

exports.list = async (req, res) => {
  try {
    scheduleFlushUsageNow();
    const today = getTodayInVietnam();
    const { ensureV3TaskResultSchema } = require("../bootstrap/ensureV3TaskResultSchema");
    await ensureV3TaskResultSchema().catch(() => {});

    const keys = await dbQueue.add(() =>
      ApiKey.findAll({
        where: { userId: req.user.id },
        include: [
          {
            model: User,
            as: "owner",
            attributes: ["id", "name", "email", "phone"],
          },
        ],
        order: [["createdAt", "DESC"]],
      })
    );

    const ids = keys.map((k) => k.id);
    const dateRange = [
      new Date(`${today}T00:00:00+07:00`),
      new Date(`${today}T23:59:59.999+07:00`),
    ];

    const v3Counts =
      ids.length === 0
        ? []
        : await dbQueue.add(() =>
            V3TaskResult.findAll({
              where: {
                apiKeyId: { [Op.in]: ids },
                createdAt: { [Op.between]: dateRange },
              },
              attributes: ["apiKeyId", [fn("COUNT", "*"), "cnt"]],
              group: ["apiKeyId"],
              raw: true,
            })
          );
    const v3Map = Object.fromEntries(
      v3Counts.map((u) => [u.apiKeyId, parseInt(u.cnt, 10) || 0])
    );

    const data = keys.map((k) => ({
      id: k.id,
      label: k.label,
      keyValue: k.keyValue,
      userId: k.userId,
      dailyLimit: k.dailyLimit,
      status: k.status,
      createdAt: k.createdAt,
      owner: k.owner,
      todayUsage: getLiveUsageCount(k.id, today) ?? v3Map[k.id] ?? 0,
    }));

    const quota = await getQuotaPayload();
    return res.status(200).json({ success: true, data, quota });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
};

exports.update = async (req, res) => {
  try {
    const { id } = req.params;
    const { label, dailyLimit, status } = req.body;
    const row = await dbQueue.add(() =>
      ApiKey.findOne({ where: { id, userId: req.user.id } })
    );
    if (!row) {
      return res.status(404).json({ success: false, message: "API key not found" });
    }

    if (label !== undefined) row.label = label;
    if (dailyLimit !== undefined) {
      const nextLimit = Math.max(1, parseInt(dailyLimit, 10) || row.dailyLimit);
      const check = await validateTotalDailyLimit(nextLimit, row.id);
      if (!check.valid) {
        return res.status(400).json({
          success: false,
          message: `Tổng giới hạn/ngày của tất cả key không được vượt ${check.max.toLocaleString("vi-VN")}`,
          quota: {
            maxPerDay: check.max,
            allocatedOthers: check.othersSum,
            remaining: check.remaining,
            requested: nextLimit,
          },
        });
      }
      row.dailyLimit = nextLimit;
    }
    if (status !== undefined) {
      const s = parseInt(status, 10);
      if ([STATUS_ON, STATUS_OFF].includes(s)) row.status = s;
    }
    await dbQueue.add(() => row.save());
    invalidateKeyCache(row.keyValue);

    return res.status(200).json({ success: true, data: row });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
};

exports.remove = async (req, res) => {
  try {
    const { id } = req.params;
    const row = await dbQueue.add(() =>
      ApiKey.findOne({ where: { id, userId: req.user.id } })
    );
    if (!row) {
      return res.status(404).json({ success: false, message: "API key not found" });
    }
    await dbQueue.add(async () => {
      await ApiKeyDailyUsage.destroy({ where: { apiKeyId: row.id } });
      await row.destroy();
    });
    invalidateKeyCache(row.keyValue);
    return res.status(200).json({ success: true, message: "Deleted" });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
};

exports.statsByUserDay = async (req, res) => {
  try {
    const { from, to } = req.query;
    const today = getTodayInVietnam();
    const dateFrom = from || today;
    const dateTo = to || today;

    const where = {
      statDate: { [Op.between]: [dateFrom, dateTo] },
      userId: req.user.id,
    };

    const aggregated = await ApiKeyDailyUsage.findAll({
      where,
      attributes: [
        "userId",
        "statDate",
        [fn("SUM", col("requestCount")), "requestCount"],
      ],
      group: ["userId", "statDate"],
      order: [["statDate", "DESC"]],
      raw: true,
    });

    const userIds = [...new Set(aggregated.map((r) => r.userId))];
    const users = userIds.length
      ? await User.findAll({
          where: { id: { [Op.in]: userIds } },
          attributes: ["id", "name", "email"],
        })
      : [];
    const userMap = Object.fromEntries(users.map((u) => [u.id, u]));

    const data = aggregated.map((r) => ({
      userId: r.userId,
      statDate: r.statDate,
      requestCount: parseInt(r.requestCount, 10) || 0,
      user: userMap[r.userId] || null,
    }));

    return res.status(200).json({
      success: true,
      data,
      range: { from: dateFrom, to: dateTo },
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
};

exports.statsByKeyDay = async (req, res) => {
  try {
    const { ensureV3TaskResultSchema } = require("../bootstrap/ensureV3TaskResultSchema");
    await ensureV3TaskResultSchema();

    const { from, to, apiKeyId } = req.query;
    const today = getTodayInVietnam();
    const dateFrom = from || today;
    const dateTo = to || today;
    const filterKeyId = apiKeyId ? parseInt(apiKeyId, 10) : null;

    const adminKeys = await ApiKey.findAll({
      where: { userId: req.user.id },
      attributes: ["id", "label", "keyValue", "dailyLimit"],
    });
    const adminKeyIds = adminKeys.map((k) => k.id);
    const keyMap = Object.fromEntries(adminKeys.map((k) => [k.id, k]));

    if (!adminKeyIds.length) {
      return res.status(200).json({
        success: true,
        data: [],
        range: { from: dateFrom, to: dateTo },
      });
    }

    const scopedKeyIds =
      Number.isFinite(filterKeyId) && filterKeyId > 0
        ? adminKeyIds.filter((id) => id === filterKeyId)
        : adminKeyIds;

    if (!scopedKeyIds.length) {
      return res.status(200).json({
        success: true,
        data: [],
        range: { from: dateFrom, to: dateTo },
      });
    }

    const usageWhere = {
      statDate: { [Op.between]: [dateFrom, dateTo] },
      userId: req.user.id,
      apiKeyId: { [Op.in]: scopedKeyIds },
    };

    const createdRange = {
      [Op.between]: [
        new Date(`${dateFrom}T00:00:00+07:00`),
        new Date(`${dateTo}T23:59:59.999+07:00`),
      ],
    };

    const [usageRows, v3Rows] = await Promise.all([
      ApiKeyDailyUsage.findAll({
        where: usageWhere,
        attributes: ["apiKeyId", "statDate", "requestCount", "userId"],
        raw: true,
      }),
      V3TaskResult.findAll({
        where: {
          apiKeyId: { [Op.in]: scopedKeyIds },
          createdAt: createdRange,
        },
        attributes: ["apiKeyId", "status", "createdAt"],
        raw: true,
      }),
    ]);

    const vnDate = (value) =>
      new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Ho_Chi_Minh" }).format(
        new Date(value)
      );

    /** key: `${apiKeyId}|${statDate}` */
    const merged = new Map();

    const touch = (id, statDate) => {
      const k = `${id}|${statDate}`;
      if (!merged.has(k)) {
        const key = keyMap[id];
        merged.set(k, {
          apiKeyId: id,
          statDate,
          requestCount: 0,
          successCount: 0,
          failedCount: 0,
          errorCount: 0,
          resultCount: 0,
          apiKey: key
            ? {
                id: key.id,
                label: key.label,
                keyValue: key.keyValue,
                dailyLimit: key.dailyLimit,
              }
            : null,
        });
      }
      return merged.get(k);
    };

    for (const row of v3Rows) {
      if (row.apiKeyId == null) continue;
      const statDate = vnDate(row.createdAt);
      if (statDate < dateFrom || statDate > dateTo) continue;
      const item = touch(row.apiKeyId, statDate);
      item.resultCount += 1;
      item.requestCount += 1;
      if (row.status === "success") item.successCount += 1;
      else if (row.status === "failed") item.failedCount += 1;
      else if (row.status === "error") item.errorCount += 1;
    }

    const data = [...merged.values()].sort((a, b) => {
      if (a.statDate === b.statDate) {
        return (b.requestCount || 0) - (a.requestCount || 0);
      }
      return a.statDate < b.statDate ? 1 : -1;
    });

    return res.status(200).json({
      success: true,
      data,
      range: { from: dateFrom, to: dateTo },
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
};

exports.statsSuccessRequests = async (req, res) => {
  try {
    const { from, to, page = "1", pageSize = "20" } = req.query;
    const today = getTodayInVietnam();
    const dateFrom = from || today;
    const dateTo = to || today;
    const take = Math.min(100, Math.max(1, parseInt(pageSize, 10) || 20));
    const currentPage = Math.max(1, parseInt(page, 10) || 1);
    const offset = (currentPage - 1) * take;

    const where = {
      userId: req.user.id,
      createdAt: {
        [Op.between]: [
          new Date(`${dateFrom}T00:00:00+07:00`),
          new Date(`${dateTo}T23:59:59.999+07:00`),
        ],
      },
    };

    const [result, summary] = await Promise.all([
      RequestData.findAndCountAll({
        where,
        attributes: [
          "id",
          "taskId",
          "attempt",
          "requestType",
          "flowUrl",
          "createdAt",
        ],
        order: [["createdAt", "DESC"]],
        limit: take,
        offset,
      }),
      RequestData.findAll({
        where,
        attributes: [
          [fn("COUNT", col("id")), "total"],
          [fn("AVG", col("attempt")), "avgAttempt"],
          [fn("MAX", col("attempt")), "maxAttempt"],
        ],
        raw: true,
      }),
    ]);

    const s = summary[0] || {};
    const total = parseInt(s.total, 10) || 0;
    const totalPages = Math.max(1, Math.ceil(total / take));

    return res.status(200).json({
      success: true,
      data: result.rows,
      summary: {
        total,
        avgAttempt: s.avgAttempt ? Number(Number(s.avgAttempt).toFixed(2)) : 0,
        maxAttempt: parseInt(s.maxAttempt, 10) || 0,
      },
      pagination: {
        page: currentPage,
        pageSize: take,
        total,
        totalPages,
        hasPrev: currentPage > 1,
        hasNext: currentPage < totalPages,
      },
      range: { from: dateFrom, to: dateTo },
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
};

exports.statsV3Results = async (req, res) => {
  try {
    const { ensureV3TaskResultSchema } = require("../bootstrap/ensureV3TaskResultSchema");
    await ensureV3TaskResultSchema();

    const { page = "1", pageSize = "20" } = req.query;
    const { where, dateFrom, dateTo, statusFilter, mediaTypeFilter, keyId } = buildV3ResultsWhere(req.query);
    const take = Math.min(100, Math.max(1, parseInt(pageSize, 10) || 20));
    const currentPage = Math.max(1, parseInt(page, 10) || 1);
    const offset = (currentPage - 1) * take;

    const summaryWhere = { ...where };

    const [result, byStatus, byMediaType] = await Promise.all([
      V3TaskResult.findAndCountAll({
        where,
        attributes: ["id", "taskId", "apiKeyId", "status", "mediaType", "result", "createdAt"],
        order: [["createdAt", "DESC"]],
        limit: take,
        offset,
      }),
      V3TaskResult.findAll({
        where: summaryWhere,
        attributes: ["status", [fn("COUNT", col("id")), "count"]],
        group: ["status"],
        raw: true,
      }),
      V3TaskResult.findAll({
        where: summaryWhere,
        attributes: ["mediaType", [fn("COUNT", col("id")), "count"]],
        group: ["mediaType"],
        raw: true,
      }),
    ]);

    const keyIds = [
      ...new Set(
        result.rows
          .map((r) => r.apiKeyId)
          .filter((id) => id != null && Number.isFinite(Number(id)))
      ),
    ];
    const keyRows = keyIds.length
      ? await ApiKey.findAll({
          where: { id: { [Op.in]: keyIds } },
          attributes: ["id", "label", "keyValue"],
        })
      : [];
    const keyMap = Object.fromEntries(keyRows.map((k) => [k.id, k]));

    const data = result.rows.map((row) => {
      const plain = row.toJSON ? row.toJSON() : row;
      plain.apiKey = plain.apiKeyId != null ? keyMap[plain.apiKeyId] || null : null;
      return plain;
    });

    const summary = { success: 0, failed: 0, error: 0, total: 0, image: 0, video: 0 };
    for (const row of byStatus) {
      const key = row.status;
      const count = parseInt(row.count, 10) || 0;
      if (summary[key] !== undefined) summary[key] = count;
      summary.total += count;
    }
    for (const row of byMediaType) {
      const mt = row.mediaType;
      const count = parseInt(row.count, 10) || 0;
      if (mt === "image" || mt === "video") summary[mt] = count;
    }

    const total = result.count || 0;
    const totalPages = Math.max(1, Math.ceil(total / take));

    return res.status(200).json({
      success: true,
      data,
      summary,
      pagination: {
        page: currentPage,
        pageSize: take,
        total,
        totalPages,
        hasPrev: currentPage > 1,
        hasNext: currentPage < totalPages,
      },
      range: { from: dateFrom, to: dateTo },
      filter: {
        apiKeyId: keyId,
        status: statusFilter,
        mediaType: mediaTypeFilter,
      },
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
};

exports.exportV3ResultsExcel = async (req, res) => {
  try {
    const { ensureV3TaskResultSchema } = require("../bootstrap/ensureV3TaskResultSchema");
    await ensureV3TaskResultSchema();

    const { where, dateFrom, dateTo, statusFilter, keyId } = buildV3ResultsWhere(req.query);

    const total = await V3TaskResult.count({ where });
    if (total > V3_EXPORT_MAX_ROWS) {
      return res.status(400).json({
        success: false,
        message: `Quá nhiều bản ghi (${total}). Giới hạn xuất ${V3_EXPORT_MAX_ROWS}. Hãy thu hẹp bộ lọc.`,
        total,
        max: V3_EXPORT_MAX_ROWS,
      });
    }

    const rows = await V3TaskResult.findAll({
      where,
      attributes: ["id", "taskId", "apiKeyId", "status", "mediaType", "result", "createdAt"],
      order: [["createdAt", "DESC"]],
    });

    const keyIds = [
      ...new Set(
        rows
          .map((r) => r.apiKeyId)
          .filter((id) => id != null && Number.isFinite(Number(id)))
      ),
    ];
    const keyRows = keyIds.length
      ? await ApiKey.findAll({
          where: { id: { [Op.in]: keyIds } },
          attributes: ["id", "label", "keyValue"],
        })
      : [];
    const keyMap = Object.fromEntries(keyRows.map((k) => [k.id, k]));

    const sheetRows = rows.map((row) => {
      const plain = row.toJSON ? row.toJSON() : row;
      const key = plain.apiKeyId != null ? keyMap[plain.apiKeyId] : null;
      const parsed = parseV3ResultFields(plain.result);
      const createdAt = plain.createdAt
        ? new Date(plain.createdAt).toLocaleString("vi-VN", {
            timeZone: "Asia/Ho_Chi_Minh",
          })
        : "";
      return {
        ID: plain.id,
        CreatedAt: createdAt,
        ApiKeyId: plain.apiKeyId ?? "",
        ApiKeyLabel: key?.label || "",
        ApiKeyValue: key?.keyValue || "",
        Status: plain.status || "",
        MediaType: plain.mediaType || "",
        TaskId: plain.taskId || "",
        Message: parsed.message || "",
        MediaUrl: parsed.mediaUrl || "",
        ResultJSON: parsed.resultJson || "",
      };
    });

    const workbook = XLSX.utils.book_new();
    const sheet = XLSX.utils.json_to_sheet(
      sheetRows.length
        ? sheetRows
        : [
            {
              ID: "",
              CreatedAt: "",
              ApiKeyId: "",
              ApiKeyLabel: "",
              ApiKeyValue: "",
              Status: "",
              TaskId: "",
              Message: "",
              MediaUrl: "",
              ResultJSON: "",
            },
          ]
    );
    XLSX.utils.book_append_sheet(workbook, sheet, "v3Results");

    const buffer = XLSX.write(workbook, { type: "buffer", bookType: "xlsx" });
    const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-");
    const filterBits = [
      dateFrom,
      dateTo,
      statusFilter || "all",
      keyId ? `key${keyId}` : "allkeys",
    ].join("_");
    const filename = `v3-results_${filterBits}_${stamp}.xlsx`;

    res.setHeader(
      "Content-Type",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    );
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    return res.status(200).send(Buffer.from(buffer));
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
};
