export function connect(channel, methods, record) {
  let sequence = 0;
  const pending = new Map();
  function stop() {
    for (const item of pending.values())
      item.reject(new Error("离线子进程已断开"));
    pending.clear();
  }
  channel.once("disconnect", stop);
  channel.once("error", stop);
  channel.on("message", async ({ id, method, value, error }) => {
    if (!method) {
      const item = pending.get(id);
      if (!item) return;
      pending.delete(id);
      if (error) item.reject(new Error(error));
      else item.resolve(value);
      return;
    }
    try {
      record?.(method);
      if (!Object.hasOwn(methods, method)) throw Error("不支持的离线操作");
      const answer = await methods[method](value);
      if (channel.connected) channel.send({ id, value: answer });
    } catch (failure) {
      if (channel.connected) channel.send({ id, error: failure.message });
    }
  });
  return (method, value) =>
    new Promise((resolve, reject) => {
      if (!channel.connected) throw Error("离线服务不可用");
      const id = ++sequence;
      pending.set(id, { resolve, reject });
      channel.send({ id, method, value });
    });
}
