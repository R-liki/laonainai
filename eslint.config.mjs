import { defineConfig, globalIgnores } from "eslint/config";
import nextCoreWebVitals from "eslint-config-next/core-web-vitals";

export default defineConfig([
  // Keep the starter on the flat config export that actually runs under the pinned ESLint/Next toolchain.
  ...nextCoreWebVitals,
  // home_care_ws 是 ROS 2 工作区：colcon 的 build/ 里有 CMake 生成的 compiler_depend.ts，不是 TypeScript。
  globalIgnores([".next/**", "out/**", "build/**", "next-env.d.ts", "home_care_ws/**", ".pgdata/**"]),
]);
