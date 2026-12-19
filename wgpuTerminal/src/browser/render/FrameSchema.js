// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Cheng Cao

// Frame ABI record sizes, shared by browser allocation and submission decoding.
export const FRAME_ABI = 8;
export const CELL_SIZE = 8;
export const STYLE_SIZE = 12;
export const FRAME_SIZE = 80;
export const SUBMISSION_SIZE = 156;
export const CANVAS_REQUEST_SIZE = 24;
export const CANVAS_TEXT_UNIT_SIZE = 1;
// Match Ghostty's base code point plus up to 64 grapheme suffix code points.
export const MAX_RUN_CODEPOINTS = 65;
export const MAX_RUN_TEXT_BYTES = MAX_RUN_CODEPOINTS * 4;
export const MAX_RUN_PIXELS = 16 * 1024 * 1024;
