// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 DeRec Alliance. All rights reserved.

//! Small pure utilities with no business meaning of their own: the clock and
//! timestamp formatting, serde helpers, and error-chain formatting. Any layer may use them; they
//! depend on nothing in this crate.

pub mod errors;
pub mod json;
pub mod time;
