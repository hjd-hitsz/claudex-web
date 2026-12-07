export function agyAccountName(account) {
  if (account?.status === "authRequired") return "登录已失效";
  if (account?.authMode === "apiKey") return "API 密钥";
  if (account?.email) {
    const [user, domain] = account.email.split("@");
    return domain?.toLowerCase() === "gmail.com" ? user : account.email;
  }
  return !account || account.status === "loading"
    ? "正在读取账号…"
    : "账号暂不可读";
}

export function agyAccountStatus(account, connected) {
  if (account?.status === "stale" || (account?.email && !connected))
    return "待更新";
  if (account?.status === "authRequired") return "请重新登录";
  if (account?.status === "loading") return "正在读取账号…";
  if (account?.status === "unavailable")
    return account.authMode === "apiKey" ? "额度不可用" : "读取失败";
  return connected ? "已连接" : "正在连接…";
}
