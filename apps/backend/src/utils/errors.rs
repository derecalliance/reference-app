// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 DeRec Alliance. All rights reserved.

//! Formatting an error with every cause under it.

use std::error::Error;

/// `error` and each of its sources, joined with `: `.
///
/// For errors whose `Display` names only the outermost step and leaves what
/// to do in the source chain — `derec-postgres-sqlx` reports a schema that
/// needs migrating that way.
pub fn chain(error: &dyn Error) -> String {
    let mut text = error.to_string();
    let mut source = error.source();
    while let Some(cause) = source {
        text.push_str(": ");
        text.push_str(&cause.to_string());
        source = cause.source();
    }
    text
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Debug, thiserror::Error)]
    #[error("outer")]
    struct Outer(#[source] std::io::Error);

    #[test]
    fn every_cause_is_named_in_order() {
        let error = Outer(std::io::Error::other("inner"));

        assert_eq!(chain(&error), "outer: inner");
    }
}
