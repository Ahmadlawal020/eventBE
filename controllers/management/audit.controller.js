const AdminAuditLog = require("../../models/management/adminAuditLog.schema");

const getAuditLogs = async (req, res) => {
  try {
    const { action, targetType, search, page = 1, limit = 30 } = req.query;
    const query = {};

    if (action) query.action = action;
    if (targetType) query.targetType = targetType;
    if (typeof search === "string" && search.trim()) {
      const escaped = search.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      query.$or = [
        { action: { $regex: escaped, $options: "i" } },
        { targetType: { $regex: escaped, $options: "i" } },
        { ipAddress: { $regex: escaped, $options: "i" } },
      ];
    }

    const pageNum = Math.max(1, Number.parseInt(page, 10) || 1);
    const limitNum = Math.min(100, Math.max(1, Number.parseInt(limit, 10) || 30));
    const skip = (pageNum - 1) * limitNum;

    const [logs, total] = await Promise.all([
      AdminAuditLog.find(query)
        .populate("admin", "firstName surname email")
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limitNum)
        .lean(),
      AdminAuditLog.countDocuments(query),
    ]);

    res.status(200).json({
      success: true,
      data: {
        logs,
        pagination: {
          total,
          page: pageNum,
          pages: Math.ceil(total / limitNum),
        },
      },
    });
  } catch (error) {
    console.error("[ADMIN GET AUDIT LOGS ERROR]", error);
    res.status(500).json({ success: false, message: "Server error fetching audit logs" });
  }
};

module.exports = {
  getAuditLogs,
};
