// wrapper（release.ts の `writeWrapper`）と、移行前の Release の `kurumi update` が、この path で CLI を起こす。
// 本番と開発の両方が、CLI が apps/cli にある Release になったら消す。
import { main } from '@kurumi/cli/main'

process.exit(await main())
