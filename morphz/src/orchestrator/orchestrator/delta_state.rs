//! Shorten only the last evaluation. All references must resolve against
//! the immutable seed in this request, even after a restart or branch.
use super::*;

pub(super) struct LiveFields {
    kernel: Vec<(&'static str, SExpr)>,
    same_schema: bool,
}

impl LiveFields {
    pub(super) fn between(seed: &SExpr, current: &SExpr) -> Self {
        let mut kernel = Vec::new();
        for (key, tag, keys) in [
            (
                "context-pressure",
                "patch-context-pressure",
                &[
                    "level",
                    "estimated-tokens",
                    "token-accuracy",
                    "active-frames",
                    "active-observations",
                ][..],
            ),
            (
                "turn-control",
                "patch-turn-control",
                &[
                    "attempt",
                    "attempts-until-checkpoint",
                    "checkpoint-due",
                    "context-transactions-used",
                    "context-tx-available",
                    "phase",
                ][..],
            ),
        ] {
            let path = ["kernel", key];
            if let (Some(old), Some(new)) = (seed.get_path(&path), current.get_path(&path)) {
                if old != new {
                    if let Some(short) = seed_field_patch(old, new, tag, keys) {
                        kernel.push((key, short));
                    }
                }
            }
        }
        if let Some(short) = single_thread_patch(seed, current) {
            kernel.push(("thread-scheduler", short));
        }
        Self {
            kernel,
            same_schema: same_return_schema(seed, current),
        }
    }

    pub(super) fn apply(self, step: &mut SExpr) {
        for (name, replacement) in self.kernel {
            if let Some(field) = step.get_path_mut(&["kernel", name]) {
                *field = replacement;
            }
        }
        // Leave the binding itself in place. Final annotation residency
        // and retries can still replace it with a full binding.
        if self.same_schema {
            if let Some(schema) = step.get_path_mut(&[
                "evaluation-environment",
                "session-io-return",
                "body_value_schema",
            ]) {
                *schema = delta_pair("body_value_schema", delta_atom("same-as-seed"));
            }
        }
    }
}

fn same_return_schema(seed: &SExpr, current: &SExpr) -> bool {
    let path = ["evaluation-environment", "session-io-return"];
    let (Some(old), Some(new)) = (seed.get_path(&path), current.get_path(&path)) else {
        return false;
    };
    // Compare all other fields, including carrier, output, caller format,
    // annotation policy and any future fields. Never inherit a delivery ID.
    new.get_path(&["carrier"]) == Some(&delta_atom("native_v3"))
        && new.get_path(&["caller_format", "id"]) == Some(&delta_atom("morphz.chat"))
        && named_form(new, "body_value_schema").is_some()
        && seed_field_patch(
            old,
            new,
            "return",
            &["delivery_id", "annotation_observation_refs"],
        )
        .is_some()
}

fn single_thread(tree: &SExpr) -> Option<&SExpr> {
    let scheduler = tree.get_path(&["kernel", "thread-scheduler"])?;
    let SExpr::List(rows) = named_form(scheduler, "threads")? else {
        return None;
    };
    let [_, row] = rows.as_slice() else {
        return None;
    };
    Some(row)
}

fn single_thread_patch(seed: &SExpr, current: &SExpr) -> Option<SExpr> {
    let old = single_thread(seed)?;
    let new = single_thread(current)?;
    if old == new
        || scheduler_thread_id(old)? != scheduler_thread_id(new)?
        || new.get_path(&["lifecycle"])? != &delta_atom("open")
        || new.get_path(&["phase"])? != &delta_atom("running")
        || new.get_path(&["delivery"])? != &delta_atom("none")
    {
        return None;
    }
    // A dialogue thread can acquire a target on its first tool call.
    // Only allow this exact append. Never infer a target from another row.
    let mut template = old.clone();
    if named_form(old, "execution-target").is_none() {
        if let Some(target) = named_form(new, "execution-target") {
            let SExpr::List(fields) = &mut template else {
                return None;
            };
            fields.push(target.clone());
        }
    }
    let row = seed_field_patch(
        &template,
        new,
        "patch-thread",
        &[
            "id",
            "kind",
            "lifecycle",
            "phase",
            "revision",
            "execution-target",
        ],
    )?;
    let mut scheduler = current.get_path(&["kernel", "thread-scheduler"])?.clone();
    *scheduler.get_path_mut(&["threads"])? = delta_list("threads", vec![row]);
    Some(scheduler)
}
