# Third-party notices

## davinci-resolve-mcp (MIT)

`lib/drx.js` is written for AutoGrade, but the DaVinci Resolve `.drx` grade format (zstd-compressed protobuf body)
and the parameter IDs it uses (Highlights 0x86000110, Shadows 0x86000111, Contrast 0x860000C1, Pivot 0x860000C0,
Saturation 0x06000005, Motion Effects 0x0C4000xx) come from the reverse-engineering work in
https://github.com/samuelgursky/davinci-resolve-mcp (resolve-advanced/vendor/drx-codec, drx-parameters).
The test fixtures in `tests/fixtures/drx/` are copied from that repository.

Copyright (c) 2025-2026 DaVinci Resolve MCP Contributors and Bradford Operations LLC — MIT License,
full text in `tests/fixtures/drx/LICENSE-davinci-resolve-mcp`.

## MediaPipe (Apache 2.0)

`vendor/mediapipe/` — see `vendor/mediapipe/LICENSE`.
