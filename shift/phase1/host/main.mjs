import { serve } from "./server.mjs";
import { createController } from "./controller.mjs";

const controller = await createController();
try {
  const server = await serve(controller);
  console.log("席间 · 离线午市。仅本机店长使用，链接五分钟内有效，仅用一次。");
  console.log(server.url);
  await new Promise((resolve) => {
    process.once("SIGINT", resolve);
    process.once("SIGTERM", resolve);
  });
  await server.close();
} finally {
  await controller.close();
}
