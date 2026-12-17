// Server test project (the root vitest.config.js lists it). The move map is off in tests: the cron suites mock
// Slack's postSlackDM and stub the car's location, so with the map on they would reach Overpass and Recollect for
// real. The map's own tests (map.test.js) inject their dependencies instead.
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    env: { SWEEPER_MOVE_MAP: '0' },
  },
});
