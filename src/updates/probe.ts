import { get } from "node:http";

/**
 * Whether the web server listening on `address` and `port` answers. The request names the host `localhost`, which the server
 * always accepts, because the address it listens on (a LAN address, say) need not be one of its allowed host names.
 * `/api/auth/status` needs no session and reads the database, so a 200 means the process is up and serving.
 */
export const answers = (address: string, port: number, timeoutMs = 3000): Promise<boolean> =>
  new Promise((resolve) => {
    const req = get({ host: address.replace(/^\[|\]$/g, ""), port, path: "/api/auth/status", headers: { host: "localhost" }, timeout: timeoutMs }, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on("timeout", () => req.destroy());
    req.on("error", () => resolve(false));
  });
