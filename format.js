"use strict";

// 数字格式化小工具: token 数紧凑显示(M/K), 速率取整

function num(v) {
  var n = typeof v === "number" ? v : Number(v || 0);
  return Number.isFinite(n) ? n : 0;
}

function trimDotZero(v) {
  return v.endsWith(".0") ? v.slice(0, v.length - 2) : v;
}

function fmtTokens(n) {
  if (n >= 1000000) return trimDotZero((n / 1000000).toFixed(1)) + "M";
  if (n >= 1000) return trimDotZero((n / 1000).toFixed(1)) + "K";
  return String(Math.round(n));
}

function fmtRate(rate) {
  if (rate >= 1000) return trimDotZero((rate / 1000).toFixed(1)) + "K";
  return String(Math.round(rate));
}

module.exports = { num: num, fmtTokens: fmtTokens, fmtRate: fmtRate };
