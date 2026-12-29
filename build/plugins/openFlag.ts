import type { Plugin } from 'vite';

/**
 * `vite --open false` 不是「不打开」：Vite 的 --open 接受网址，会把 false 当路径，弹出
 * http://localhost:<端口>/false（404）。临时起服务时常被这样写，这里统一按「不打开」处理。
 * 正确写法是 --no-open；本项目默认就不打开，只有 `npm run dev` 带 --open。
 */
export function openFlagPlugin(): Plugin {
  return {
    name: 'ulink-open-flag',
    configResolved(config) {
      for (const target of [config.server, config.preview]) {
        if (target.open === 'false') target.open = false;
      }
    },
  };
}
