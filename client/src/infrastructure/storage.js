export const saved = (key, fallback) => {
  try {
    return JSON.parse(localStorage.getItem(key)) ?? fallback;
  } catch {
    return fallback;
  }
};

export function persist(key, value) {
  localStorage.setItem(key, JSON.stringify(value));
}

export function browserIndexedDB(host = globalThis) {
  try {
    return host.indexedDB;
  } catch {
    // 浏览器可以禁止当前站点访问数据库。
  }
}
