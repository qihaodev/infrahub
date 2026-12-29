import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // CLI 集成测试需要等待真实进程及其 ansible-playbook 替身退出。
    testTimeout: 20_000,
  },
});
