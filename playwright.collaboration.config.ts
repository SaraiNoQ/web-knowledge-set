import { defineConfig } from "@playwright/test";
export default defineConfig({
  testDir:"./e2e",testMatch:"collaboration.spec.ts",workers:1,
  use:{baseURL:"http://127.0.0.1:4184",trace:"retain-on-failure",screenshot:"only-on-failure"},
  webServer:{command:"node --import tsx tests/collaboration-e2e-server.ts",url:"http://127.0.0.1:4184/health",reuseExistingServer:false},
  projects:[{name:"chromium",use:{...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE?{launchOptions:{executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE}}:{})}}],
});
