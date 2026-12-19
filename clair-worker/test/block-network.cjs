// CI 断网守卫：防止 Worker 契约测试再次依赖真实外网（估值/新闻源抖动会导致每次推送都红）。
// 测试必须显式用桩替换 globalThis.fetch 才能发起请求；未打桩的真实外网请求会立即失败。
globalThis.fetch = function blockedFetch(input) {
  throw new Error(
    'OFFLINE_CONTRACT_TEST: unstubbed network request blocked: ' + String(input).slice(0, 120),
  );
};
