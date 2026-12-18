import next from "eslint-config-next";

/**
 * ESLint 扁平配置（Next 官方规则 + 项目自定补充）
 *
 * 只用 Next 官方那套即可拿到 TypeScript 解析与 React Hooks 规则；
 * 这里额外强调的两条是为了堵住「编译器抓不到、但已经咬过人」的失误：
 *   - no-unused-vars：删字段后忘了清理引用（例：hasMore 删除后 absorb 仍在读）
 *   - no-fallthrough：switch 分支穿透（工具分派处大量使用 switch）
 */
export default [
  ...next,
  {
    // 只作用于 TS 文件：@typescript-eslint 插件由 next/typescript 那一项提供
    files: ["**/*.ts", "**/*.tsx"],
    rules: {
      "no-unused-vars": "off", // 交给 TS 版
      "@typescript-eslint/no-unused-vars": [
        "warn",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_" },
      ],
      "no-fallthrough": "error",
      /**
       * next 16 的 react-hooks v6 新增了编译器导向的规则。`set-state-in-effect`
       * 在这份代码库里命中 32 处（都是「请求回来就 setState」的常规写法），
       * 要清零必须重构成 useSyncExternalStore / 事件驱动，属于独立工程。
       * 先降为 warning，让它在 CI 里可见但不阻塞，逐步收敛。
       */
      "react-hooks/set-state-in-effect": "warn",
      /**
       * 同理：这份代码库里用 ref 承接「最新值」是刻意写法（避免闭包旧值），
       * 规则命中的是写法本身而非缺陷。先可见、不阻塞。
       */
      "react-hooks/immutability": "warn",
      /**
       * `Date.now()` 在 async 服务端组件里取截止时间，不是渲染期副作用；
       * 规则无法区分 RSC 与客户端渲染，误报。关掉。
       */
      "react-hooks/purity": "off",
    },
  },
  {
    ignores: [
      ".next/**",
      "node_modules/**",
      "public/**",
      "data/**",
      "sandbox/**",
      "*.config.{js,mjs,ts}",
      "next-env.d.ts",
    ],
  },
];
