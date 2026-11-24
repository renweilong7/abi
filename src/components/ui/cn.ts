import { clsx, type ClassValue } from "clsx";

/** 纯函数工具：服务端组件与客户端组件都可以调用 */
export function cn(...inputs: ClassValue[]) {
  return clsx(inputs);
}
