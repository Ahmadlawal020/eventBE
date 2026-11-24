/**
 * Shared Mongoose immutability plugin (ISO 15489-1:2016 Clause 5.2.2.3 — Integrity).
 * Blocks all in-place document/query mutations and deletions on append-only audit collections.
 */
function immutableRecordPlugin(schema, options = {}) {
  const label = options.label || "Audit record";
  const modifyMessage = `${label} entries cannot be modified.`;
  const deleteMessage = `${label} entries cannot be deleted.`;

  const blockModify = function () {
    throw new Error(modifyMessage);
  };

  const blockDelete = function () {
    throw new Error(deleteMessage);
  };

  schema.pre("save", function (next) {
    if (!this.isNew) {
      return next(new Error(modifyMessage));
    }
    return next();
  });

  for (const hook of [
    "findOneAndUpdate",
    "updateOne",
    "updateMany",
    "replaceOne",
    "findOneAndReplace",
  ]) {
    schema.pre(hook, blockModify);
  }

  schema.pre("findOneAndDelete", blockDelete);
  schema.pre("deleteMany", blockDelete);
  schema.pre("deleteOne", { document: true, query: true }, blockDelete);
}

module.exports = immutableRecordPlugin;
