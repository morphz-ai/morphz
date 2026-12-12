use super::*;

#[derive(Debug, Clone, Default)]
pub(in crate::orchestrator::context) struct ObservationMetadata {
    pub(in crate::orchestrator::context) sequence: u64,
    pub(in crate::orchestrator::context) turn: usize,
    pub(in crate::orchestrator::context) attempt: Option<usize>,
    pub(in crate::orchestrator::context) caused_by: Option<String>,
    pub(in crate::orchestrator::context) resource: Option<ContextResource>,
    pub(in crate::orchestrator::context) freshness: ContextFreshness,
    pub(in crate::orchestrator::context) usage: ContextUsage,
}

pub(in crate::orchestrator::context) type ResourceVersions =
    BTreeMap<(String, String), Vec<(String, u64, Option<String>)>>;

pub(in crate::orchestrator::context) fn observation_metadata(
    events: &[Event],
    state: &MindState,
) -> HashMap<String, ObservationMetadata> {
    let references = ContextReferences::from_events(events);
    let mut event_turns = HashMap::new();
    let mut attempt_ids = HashMap::new();
    let mut current_turn = 0usize;
    let mut current_attempt = 0usize;
    for event in events {
        if matches!(
            event.event_type.as_str(),
            TYPE_USER_MESSAGE
                | crate::event::TYPE_SESSION_MESSAGE
                | TYPE_SESSION_SIGNAL
                | TYPE_RUNTIME_WAKE
        ) {
            current_turn += 1;
            current_attempt = 0;
        }
        if event.topic == "chat/assistant_call" {
            current_attempt += 1;
            if let Some(attempt_id) = event
                .payload
                .get("attempt_id")
                .and_then(|value| value.as_str())
            {
                attempt_ids.insert(attempt_id.to_string(), current_attempt);
            }
        }
        event_turns.insert(event.id.clone(), current_turn);
    }

    let latest_turn = current_turn;
    let mut metadata = events
        .iter()
        .enumerate()
        .filter(|(_, event)| is_observation(event))
        .map(|(index, event)| {
            let sequence = event.sequence.unwrap_or((index + 1) as u64);
            let attempt = event
                .payload
                .get("attempt_id")
                .and_then(|value| value.as_str())
                .and_then(|id| attempt_ids.get(id).copied());
            // Delivery failure answers no question. Bind that fact to the
            // accepted request, not merely to the failed internal attempt.
            let caused_by = crate::event::terminal_delivery_state(event)
                .and_then(|_| event.payload.get("root_turn_id"))
                .and_then(|value| value.as_str())
                .map(|id| references.display(id).to_owned())
                .or_else(|| {
                    ["source_event_id", "tool_call_id", "attempt_id"]
                        .iter()
                        .find_map(|key| {
                            event
                                .payload
                                .get(*key)
                                .and_then(|value| value.as_str())
                                .map(ToOwned::to_owned)
                        })
                });
            (
                event.id.clone(),
                ObservationMetadata {
                    sequence,
                    turn: event_turns.get(&event.id).copied().unwrap_or(0),
                    attempt,
                    caused_by,
                    resource: context_resource(event),
                    ..Default::default()
                },
            )
        })
        .collect::<HashMap<_, _>>();

    for relation in &state.relations {
        if relation.relation != "supersedes" {
            continue;
        }
        if let Some(subject) = metadata.get_mut(&relation.subject) {
            subject.freshness.latest.get_or_insert(true);
            subject.freshness.supersedes.push(relation.object.clone());
        }
        if let Some(object) = metadata.get_mut(&relation.object) {
            object.freshness.latest = Some(false);
            object
                .freshness
                .superseded_by
                .push(relation.subject.clone());
        }
    }

    let mut resources = ResourceVersions::new();
    for (id, item) in &metadata {
        if state.retired.contains(id) {
            continue;
        }
        if let Some(resource) = &item.resource {
            resources
                .entry((resource.kind.clone(), resource.key.clone()))
                .or_default()
                .push((id.clone(), item.sequence, resource.version.clone()));
        }
    }
    for entries in resources.values_mut() {
        entries.sort_by_key(|(_, sequence, _)| *sequence);
        let Some((latest_id, _, latest_version)) = entries.last().cloned() else {
            continue;
        };
        if let Some(latest) = metadata.get_mut(&latest_id) {
            latest.freshness.latest = Some(true);
        }
        for (id, _, version) in entries.iter().take(entries.len().saturating_sub(1)) {
            if version == &latest_version {
                continue;
            }
            if let Some(older) = metadata.get_mut(id) {
                older.freshness.latest = Some(false);
                if !older.freshness.superseded_by.contains(&latest_id) {
                    older.freshness.superseded_by.push(latest_id.clone());
                }
            }
        }
    }

    let mut usage = HashMap::<String, ContextUsage>::new();
    for (index, event) in events.iter().enumerate() {
        let sequence = event.sequence.unwrap_or((index + 1) as u64);
        let event_turn = event_turns.get(&event.id).copied().unwrap_or(0);
        let recent = event_turn.saturating_add(2) >= latest_turn;
        if event.event_type == TYPE_TOOL_OUTPUT
            && event
                .payload
                .get("tool_name")
                .and_then(|value| value.as_str())
                == Some("recall")
        {
            let recalled_id = event
                .payload
                .get("text")
                .and_then(|value| value.as_str())
                .and_then(|text| serde_json::from_str::<serde_json::Value>(text).ok())
                .and_then(|value| {
                    value
                        .get("event_id")
                        .and_then(|id| id.as_str())
                        .and_then(|id| references.resolve(id).ok())
                });
            if let Some(recalled_id) = recalled_id {
                let item = usage.entry(recalled_id).or_default();
                item.recall_count_total += 1;
                item.recall_count_recent += usize::from(recent);
                item.last_recalled_sequence = Some(sequence);
            }
        }
        if event.event_type == TYPE_CONTEXT_TRANSACTION
            && event.topic == "chat/context_tx_committed"
        {
            let parsed = event
                .payload
                .get("transaction")
                .and_then(|value| value.as_str())
                .and_then(|transaction| parse_transaction(transaction).ok());
            if let Some(parsed) = parsed {
                for source in transaction_sources(&parsed) {
                    let item = usage.entry(source).or_default();
                    item.reference_count_total += 1;
                    item.reference_count_recent += usize::from(recent);
                    item.last_referenced_sequence = Some(sequence);
                }
            }
        }
    }
    for frame in state
        .frames
        .iter()
        .filter(|frame| !state.retired.contains(&frame.id))
    {
        for source in &frame.sources {
            usage
                .entry(source.clone())
                .or_default()
                .referenced_by_active_frames += 1;
        }
    }
    for (id, item) in usage {
        if let Some(target) = metadata.get_mut(&id) {
            target.usage = item;
        }
    }
    metadata
}

pub(in crate::orchestrator::context) fn transaction_sources(
    transaction: &ParsedTransaction,
) -> Vec<String> {
    transaction
        .operations
        .iter()
        .filter_map(|operation| as_list(operation, "context operation").ok())
        .filter(|operation| {
            operation
                .first()
                .and_then(|item| as_atom(item, "operation").ok())
                .is_some_and(|name| name == "derive" || name == "revise")
        })
        .filter_map(|operation| operation.get(2))
        .filter_map(|item| parse_sources(item).ok())
        .flatten()
        .collect()
}

pub(in crate::orchestrator::context) fn context_resource(event: &Event) -> Option<ContextResource> {
    let value = event.payload.get("context_resource")?.as_object()?;
    Some(ContextResource {
        kind: value.get("kind")?.as_str()?.to_string(),
        key: value.get("key")?.as_str()?.to_string(),
        version: value
            .get("version")
            .and_then(|version| version.as_str())
            .map(ToOwned::to_owned),
    })
}

pub(in crate::orchestrator::context) fn existing_context_commit(
    event: &Event,
    context_id: &str,
    session_id: &str,
    acting_principal_id: Option<&str>,
    require_exact_base_version: bool,
    model_scope_hash: Option<&str>,
    transaction: &ParsedTransaction,
) -> Result<ContextCommit, DynError> {
    let payload = &event.payload;
    let matches_route = event.event_type == TYPE_CONTEXT_TRANSACTION
        && event.topic == "chat/context_tx_committed"
        && event.actor == "Agent-Context"
        && payload
            .get("context_id")
            .and_then(serde_json::Value::as_str)
            == Some(context_id)
        && payload
            .get("session_id")
            .and_then(serde_json::Value::as_str)
            == Some(session_id)
        && match payload.get("principal_id") {
            None | Some(serde_json::Value::Null) => acting_principal_id.is_none(),
            Some(value) => value
                .as_str()
                .is_some_and(|id| Some(id) == acting_principal_id),
        }
        && match payload.get("model_command_scope_hash") {
            None => model_scope_hash.is_none(),
            Some(value) => value
                .as_str()
                .is_some_and(|hash| Some(hash) == model_scope_hash),
        }
        && payload
            .get("transaction_id")
            .and_then(serde_json::Value::as_str)
            == Some(event.id.as_str());
    if !matches_route {
        return Err(format!(
            "Context transaction identity '{}' is already used by a different durable fact",
            event.id
        )
        .into());
    }
    let before_version = payload
        .get("before_version")
        .and_then(serde_json::Value::as_u64)
        .ok_or_else(|| format!("Context transaction '{}' has no before_version", event.id))?;
    let after_version = payload
        .get("after_version")
        .and_then(serde_json::Value::as_u64)
        .ok_or_else(|| format!("Context transaction '{}' has no after_version", event.id))?;
    let requested_base_version = payload
        .get("requested_base_version")
        .and_then(serde_json::Value::as_u64)
        .ok_or_else(|| {
            format!(
                "Context transaction '{}' has no requested_base_version",
                event.id
            )
        })?;
    // A durable ID can also be supplied through the auto-rebasing Host
    // authority. Its receipt does not certify a different exact parent.
    if require_exact_base_version && before_version != transaction.base_version {
        return Err(Box::new(RuntimeContextVersionConflict {
            requested: transaction.base_version,
            current: before_version,
        }));
    }
    let mut expected = transaction.clone();
    expected.base_version = before_version;
    let expected_transaction = render_parsed_transaction(&expected);
    if requested_base_version != transaction.base_version
        || payload
            .get("transaction")
            .and_then(serde_json::Value::as_str)
            != Some(expected_transaction.as_str())
    {
        return Err(format!(
            "Context transaction identity '{}' cannot be reused with different content",
            event.id
        )
        .into());
    }
    let reason = payload
        .get("reason")
        .filter(|value| !value.is_null())
        .map(|value| serde_json::from_value(value.clone()))
        .transpose()?;
    let token_effect = serde_json::from_value(
        payload
            .get("token_effect")
            .cloned()
            .ok_or_else(|| format!("Context transaction '{}' has no token_effect", event.id))?,
    )?;
    let changes = serde_json::from_value(
        payload
            .get("changes")
            .cloned()
            .ok_or_else(|| format!("Context transaction '{}' has no changes", event.id))?,
    )?;
    Ok(ContextCommit {
        transaction_id: event.id.clone(),
        before_version,
        after_version,
        reason,
        token_effect,
        changes,
    })
}

pub(in crate::orchestrator::context) fn parse_transaction(
    input: &str,
) -> Result<ParsedTransaction, String> {
    let expr = parse(input).map_err(|error| error.to_string())?;
    let list = as_list(&expr, "context transaction")?;
    expect_head(list, "context-tx")?;

    let mut base_version = None;
    let mut reason = None;
    let mut operations = Vec::new();
    for item in list.iter().skip(1) {
        let child = as_list(item, "context-tx child")?;
        let head = atom_at(child, 0, "operation")?;
        if head == "base-version" {
            if child.len() != 2 || base_version.is_some() {
                return Err("context-tx must contain exactly one (base-version N)".to_string());
            }
            base_version = Some(
                atom_at(child, 1, "base-version")?
                    .parse::<u64>()
                    .map_err(|_| "base-version must be a non-negative integer".to_string())?,
            );
        } else if head == "reason" {
            if child.len() != 2 || reason.is_some() {
                return Err("context-tx may contain at most one (reason \"...\")".to_string());
            }
            reason = Some(atom_at(child, 1, "reason")?.to_string());
        } else {
            operations.push(item.clone());
        }
    }

    if operations.is_empty() {
        return Err("context-tx requires at least one mutation operation".to_string());
    }
    let mut transaction = ParsedTransaction {
        base_version: base_version.ok_or("missing (base-version N)")?,
        reason,
        operations,
    };
    normalize_transaction_bodies(&mut transaction)?;
    Ok(transaction)
}

pub(in crate::orchestrator::context) fn normalize_transaction_bodies(
    transaction: &mut ParsedTransaction,
) -> Result<(), String> {
    for operation in &mut transaction.operations {
        let items = match operation {
            SExpr::List(items) => items,
            _ => return Err("context operation must be an S-expression List".to_string()),
        };
        let name = atom_at(items, 0, "operation name")?.to_string();
        match name.as_str() {
            "create" => {
                if items.len() < 3 {
                    return Err(
                        "create requires at least one BODY: (create ID BODY...)".to_string()
                    );
                }
                if items.iter().skip(2).any(is_from_expression) {
                    return Err(
                        "create does not accept (from SOURCE...); use (derive ID (from SOURCE...) BODY...) when evidence sources are present"
                            .to_string(),
                    );
                }
                reject_nested_context_operations(&items[2..])?;
                normalize_body_tail(items, 2);
            }
            "derive" => {
                if items.len() < 4 || !items.get(2).is_some_and(is_from_expression) {
                    return Err(
                        "derive must place its sources after ID and provide at least one BODY: (derive ID (from SOURCE...) BODY...)"
                            .to_string(),
                    );
                }
                reject_nested_context_operations(&items[3..])?;
                normalize_body_tail(items, 3);
            }
            "revise" => {
                if items.len() < 3 {
                    return Err(
                        "revise requires at least one BODY: (revise ID BODY...) or (revise ID (from SOURCE...) BODY...)"
                            .to_string(),
                    );
                }
                let body_start = if items.get(2).is_some_and(is_from_expression) {
                    if items.len() < 4 {
                        return Err(
                            "revise requires at least one BODY after (from SOURCE...)".to_string()
                        );
                    }
                    3
                } else {
                    2
                };
                reject_nested_context_operations(&items[body_start..])?;
                normalize_body_tail(items, body_start);
            }
            _ => {}
        }
    }
    Ok(())
}

pub(in crate::orchestrator::context) fn reject_nested_context_operations(
    bodies: &[SExpr],
) -> Result<(), String> {
    fn nested_operation(expression: &SExpr) -> Option<&str> {
        let SExpr::List(items) = expression else {
            return None;
        };
        if let Some(SExpr::Atom(head)) = items.first() {
            if CONTEXT_OPERATIONS.iter().any(|spec| spec.name == head)
                || head == "finalize-retirement"
            {
                return Some(head.as_str());
            }
        }
        items.iter().find_map(nested_operation)
    }

    if let Some(operation) = bodies.iter().find_map(nested_operation) {
        return Err(format!(
            "Context operation '({operation} ...)' is nested inside a create/derive/revise BODY and will not execute; close the BODY and move the operation to the context-tx top level"
        ));
    }
    Ok(())
}

pub(in crate::orchestrator::context) fn normalize_body_tail(
    items: &mut Vec<SExpr>,
    body_start: usize,
) {
    if items.len().saturating_sub(body_start) <= 1 {
        return;
    }
    let bodies = items.drain(body_start..).collect::<Vec<_>>();
    items.push(list("context-body", bodies));
}

pub(in crate::orchestrator::context) fn is_from_expression(expression: &SExpr) -> bool {
    matches!(
        expression,
        SExpr::List(items)
            if matches!(items.first(), Some(SExpr::Atom(head)) if head == "from")
    )
}

pub(in crate::orchestrator::context) fn resolve_transaction_references(
    transaction: &mut ParsedTransaction,
    references: &ContextReferences,
) -> Result<(), String> {
    for operation in &mut transaction.operations {
        let items = match operation {
            SExpr::List(items) => items,
            _ => return Err("context operation must be an S-expression List".to_string()),
        };
        let name = atom_at(items, 0, "operation name")?.to_string();
        match name.as_str() {
            "derive" => resolve_from_references(
                items
                    .get_mut(2)
                    .ok_or("derive is missing (from SOURCE...)")?,
                references,
            )?,
            "revise" if items.len() == 4 => resolve_from_references(
                items
                    .get_mut(2)
                    .ok_or("revise is missing (from SOURCE...)")?,
                references,
            )?,
            "retire" | "restore" | "protect" | "unprotect" => {
                for item in items.iter_mut().skip(1) {
                    resolve_reference_atom(item, references)?;
                }
            }
            "relate" | "unrelate" => {
                for index in [1, 3] {
                    let item = items.get_mut(index).ok_or_else(|| {
                        format!(
                            "{} is missing reference arguments; expected SUBJECT RELATION OBJECT",
                            name
                        )
                    })?;
                    resolve_reference_atom(item, references)?;
                }
            }
            _ => {}
        }
    }
    Ok(())
}

/// Returns only identifiers that the transaction can semantically read or
/// collide with. This keeps Observation validation proportional to the actual
/// SExpr instead of the total persisted Event count.
pub(in crate::orchestrator::context) fn transaction_reference_candidates(
    transaction: &ParsedTransaction,
) -> Result<BTreeSet<String>, String> {
    let mut candidates = BTreeSet::new();
    for operation in &transaction.operations {
        let items = as_list(operation, "context operation")?;
        let name = atom_at(items, 0, "operation name")?;
        match name {
            "create" | "checkpoint" | "rollback" => {
                candidates.insert(atom_at(items, 1, "Context ID")?.to_string());
            }
            "derive" => {
                candidates.insert(atom_at(items, 1, "frame ID")?.to_string());
                let sources = as_list(items.get(2).ok_or("derive is missing from")?, "from")?;
                expect_head(sources, "from")?;
                for source in sources.iter().skip(1) {
                    candidates.insert(as_atom(source, "source")?.to_string());
                }
            }
            "revise" => {
                candidates.insert(atom_at(items, 1, "frame ID")?.to_string());
                if items.len() == 4 {
                    let sources = as_list(items.get(2).ok_or("revise is missing from")?, "from")?;
                    expect_head(sources, "from")?;
                    for source in sources.iter().skip(1) {
                        candidates.insert(as_atom(source, "source")?.to_string());
                    }
                }
            }
            "retire" | "restore" | "protect" | "unprotect" | "drop-checkpoint" => {
                for item in items.iter().skip(1) {
                    candidates.insert(as_atom(item, "Context ID")?.to_string());
                }
            }
            "finalize-retirement" => {
                candidates.insert(atom_at(items, 1, "frame ID")?.to_string());
            }
            "relate" | "unrelate" => {
                candidates.insert(atom_at(items, 1, "relation subject")?.to_string());
                candidates.insert(atom_at(items, 3, "relation object")?.to_string());
            }
            "place" => {
                candidates.insert(atom_at(items, 1, "frame ID")?.to_string());
            }
            // Session attention targets belong to SessionStore, not the Event
            // Store, and therefore must never be interpreted as observations.
            "retire-session" | "restore-session" => {}
            _ => {}
        }
    }
    Ok(candidates)
}

pub(in crate::orchestrator::context) fn reject_causally_protected_retirements(
    transaction: &ParsedTransaction,
    causally_protected_ids: &BTreeSet<String>,
) -> Result<(), String> {
    if causally_protected_ids.is_empty() {
        return Ok(());
    }
    for operation in &transaction.operations {
        let items = as_list(operation, "context operation")?;
        if atom_at(items, 0, "operation name")? != "retire" {
            continue;
        }
        for item in items.iter().skip(1) {
            let id = as_atom(item, "retire target")?;
            if causally_protected_ids.contains(id) {
                return Err(format!(
                    "'{}' is the undelivered root request of the current Activation and is causally protected by the Runtime; it cannot be retired before the current reply or work delivery completes",
                    id
                ));
            }
        }
    }
    Ok(())
}

pub(in crate::orchestrator::context) fn resolve_from_references(
    expression: &mut SExpr,
    references: &ContextReferences,
) -> Result<(), String> {
    let items = match expression {
        SExpr::List(items) => items,
        _ => return Err("from must be an S-expression List".to_string()),
    };
    expect_head(items, "from")?;
    for item in items.iter_mut().skip(1) {
        resolve_reference_atom(item, references)?;
    }
    Ok(())
}

pub(in crate::orchestrator::context) fn resolve_reference_atom(
    expression: &mut SExpr,
    references: &ContextReferences,
) -> Result<(), String> {
    let SExpr::Atom(reference) = expression else {
        return Err("Context reference must be an Atom".to_string());
    };
    *reference = references.resolve(reference)?;
    Ok(())
}

pub(in crate::orchestrator::context) fn render_parsed_transaction(
    transaction: &ParsedTransaction,
) -> String {
    let mut items = vec![
        atom("context-tx"),
        list(
            "base-version",
            vec![atom(transaction.base_version.to_string())],
        ),
    ];
    if let Some(reason) = &transaction.reason {
        items.push(list("reason", vec![atom(reason)]));
    }
    items.extend(transaction.operations.iter().cloned());
    SExpr::List(items).to_string()
}

/// Rebase a stale transaction when every operation's semantic read/write set
/// is unchanged since the model's Context Encoding. The global Mind version
/// remains the physical commit sequence; object-local clocks are the conflict
/// boundaries. A stale transaction is rewritten only after its complete
/// operation list passes, preserving atomicity.
pub(in crate::orchestrator::context) fn rebase_stale_context_transaction(
    current: &MindState,
    transaction: &mut ParsedTransaction,
) -> Result<(), String> {
    let requested_base = transaction.base_version;
    if requested_base > current.version {
        return Err(format!(
            "Context transaction is based on future version {}; current Mind version is {}",
            requested_base, current.version
        ));
    }
    if requested_base == current.version {
        return Ok(());
    }
    if current.mutation_clocks.global_barrier_version > requested_base {
        return Err(format!(
            "Context global-barrier conflict: broad Mind state changed at version {} after the transaction read version {}",
            current.mutation_clocks.global_barrier_version, requested_base
        ));
    }

    let mut frames_created_in_transaction = BTreeSet::new();
    let mut checkpoints_created_in_transaction = BTreeSet::new();
    for operation in &transaction.operations {
        let items = as_list(operation, "context operation")?;
        let name = atom_at(items, 0, "operation name")?;
        match name {
            "create" => {
                let id = atom_at(items, 1, "frame id")?;
                if current.frames.iter().any(|frame| frame.id == id) {
                    return Err(format!(
                        "Frame MVCC conflict: transaction intends to create '{}', but the ID already exists at Mind version {}",
                        id, current.version
                    ));
                }
                frames_created_in_transaction.insert(id.to_string());
            }
            "derive" => {
                let id = atom_at(items, 1, "frame id")?;
                if current.frames.iter().any(|frame| frame.id == id) {
                    return Err(format!(
                        "Frame MVCC conflict: transaction intends to derive '{}', but the ID already exists at Mind version {}",
                        id, current.version
                    ));
                }
                let sources = parse_sources(items.get(2).ok_or("derive is missing from")?)?;
                for source in &sources {
                    ensure_frame_read_is_current(
                        current,
                        source,
                        requested_base,
                        &frames_created_in_transaction,
                    )?;
                }
                frames_created_in_transaction.insert(id.to_string());
            }
            "revise" => {
                let id = atom_at(items, 1, "frame id")?;
                ensure_frame_write_is_current(
                    current,
                    id,
                    requested_base,
                    &frames_created_in_transaction,
                )?;
                if items.len() == 4 {
                    let sources = parse_sources(items.get(2).ok_or("revise is missing from")?)?;
                    for source in &sources {
                        ensure_frame_read_is_current(
                            current,
                            source,
                            requested_base,
                            &frames_created_in_transaction,
                        )?;
                    }
                }
            }
            "retire" => {
                require_min_len(items, 2, "(retire ID...)")?;
                for item in items.iter().skip(1) {
                    let id = validated_id(as_atom(item, "retire target")?)?;
                    ensure_lifecycle_write_is_current(
                        current,
                        id,
                        requested_base,
                        &frames_created_in_transaction,
                    )?;
                    ensure_frame_read_is_current(
                        current,
                        id,
                        requested_base,
                        &frames_created_in_transaction,
                    )?;
                }
            }
            "restore" | "protect" | "unprotect" => {
                require_min_len(items, 2, "lifecycle operation")?;
                for item in items.iter().skip(1) {
                    let id = validated_id(as_atom(item, "lifecycle target")?)?;
                    ensure_lifecycle_write_is_current(
                        current,
                        id,
                        requested_base,
                        &frames_created_in_transaction,
                    )?;
                }
            }
            "finalize-retirement" => {
                // Runtime-authored finalization carries retirement generation,
                // Frame revision, and eligibility fences. The application path
                // turns a stale fence into an audited no-op.
            }
            "place" => {
                require_len(
                    items,
                    3,
                    "(place FRAME first|last|(before FRAME)|(after FRAME))",
                )?;
                ensure_tracking_covers(current, requested_base, "Frame order")?;
                if current.mutation_clocks.frame_order_version > requested_base {
                    return Err(format!(
                        "Frame order MVCC conflict: order changed at Mind version {} after the transaction read Mind version {}",
                        current.mutation_clocks.frame_order_version, requested_base
                    ));
                }
                let id = validated_id(atom_at(items, 1, "frame id")?)?;
                ensure_frame_read_is_current(
                    current,
                    id,
                    requested_base,
                    &frames_created_in_transaction,
                )?;
                if let SExpr::List(position) = &items[2] {
                    if position.len() == 2 {
                        let anchor = validated_id(atom_at(position, 1, "place anchor")?)?;
                        ensure_frame_read_is_current(
                            current,
                            anchor,
                            requested_base,
                            &frames_created_in_transaction,
                        )?;
                    }
                }
            }
            "relate" | "unrelate" => {
                require_len(
                    items,
                    4,
                    "(relate SUBJECT RELATION OBJECT) / (unrelate SUBJECT RELATION OBJECT)",
                )?;
                let subject = validated_id(atom_at(items, 1, "relation subject")?)?;
                let relation = validated_id(atom_at(items, 2, "relation name")?)?;
                let object = validated_id(atom_at(items, 3, "relation object")?)?;
                ensure_frame_read_is_current(
                    current,
                    subject,
                    requested_base,
                    &frames_created_in_transaction,
                )?;
                ensure_frame_read_is_current(
                    current,
                    object,
                    requested_base,
                    &frames_created_in_transaction,
                )?;
                ensure_tracking_covers(current, requested_base, "Relation")?;
                let key = relation_mutation_key(subject, relation, object);
                if current
                    .mutation_clocks
                    .relation_versions
                    .get(&key)
                    .is_some_and(|version| *version > requested_base)
                {
                    return Err(format!(
                        "Relation MVCC conflict: '{} {} {}' changed after the transaction read Mind version {}",
                        subject, relation, object, requested_base
                    ));
                }
            }
            "checkpoint" => {
                require_len(items, 2, "(checkpoint ID)")?;
                let id = validated_id(atom_at(items, 1, "checkpoint id")?)?;
                ensure_tracking_covers(current, requested_base, "Checkpoint")?;
                if current
                    .mutation_clocks
                    .checkpoint_versions
                    .get(id)
                    .is_some_and(|version| *version > requested_base)
                {
                    return Err(format!(
                        "Checkpoint MVCC conflict: '{}' changed after the transaction read Mind version {}",
                        id, requested_base
                    ));
                }
                if current
                    .checkpoints
                    .iter()
                    .any(|checkpoint| checkpoint.id == id)
                {
                    return Err(format!(
                        "Checkpoint MVCC conflict: transaction intends to create '{}', but the ID already exists at Mind version {}",
                        id, current.version
                    ));
                }
                checkpoints_created_in_transaction.insert(id.to_string());
            }
            "drop-checkpoint" => {
                require_min_len(items, 2, "(drop-checkpoint ID...)")?;
                ensure_tracking_covers(current, requested_base, "Checkpoint")?;
                for item in items.iter().skip(1) {
                    let id = validated_id(as_atom(item, "checkpoint id")?)?;
                    if checkpoints_created_in_transaction.contains(id) {
                        continue;
                    }
                    if current
                        .mutation_clocks
                        .checkpoint_versions
                        .get(id)
                        .is_some_and(|version| *version > requested_base)
                    {
                        return Err(format!(
                            "Checkpoint MVCC conflict: '{}' changed after the transaction read Mind version {}",
                            id, requested_base
                        ));
                    }
                }
            }
            "rollback" => {
                return Err(format!(
                    "Context global-barrier conflict: rollback cannot be rebased from Mind version {} onto {}; reread the latest Context Encoding",
                    requested_base, current.version
                ));
            }
            "retire-session" | "restore-session" => {
                return Err(format!(
                    "Session attention MVCC conflict: '{}' cannot be rebased from Mind version {} onto {} because Session attention is stored outside the Mind projection",
                    name, requested_base, current.version
                ));
            }
            other => {
                return Err(format!("unknown Context primitive '{other}'"));
            }
        }
    }

    transaction.base_version = current.version;
    Ok(())
}

pub(in crate::orchestrator::context) fn ensure_tracking_covers(
    current: &MindState,
    requested_base: u64,
    boundary: &str,
) -> Result<(), String> {
    let Some(started) = current.mutation_clocks.tracking_started_version else {
        return Err(format!(
            "{boundary} MVCC history is unavailable for this legacy Mind projection; retry from current Mind version {} to establish an object-level rebase boundary",
            current.version
        ));
    };
    if requested_base < started {
        return Err(format!(
            "{boundary} MVCC history starts at Mind version {started}, after the transaction read version {requested_base}; retry from the latest Context Encoding"
        ));
    }
    if current.mutation_clocks.global_barrier_version > requested_base {
        return Err(format!(
            "Context global-barrier conflict: broad Mind state changed at version {} after the transaction read version {}",
            current.mutation_clocks.global_barrier_version, requested_base
        ));
    }
    Ok(())
}

pub(in crate::orchestrator::context) fn ensure_lifecycle_write_is_current(
    current: &MindState,
    id: &str,
    requested_base: u64,
    frames_created_in_transaction: &BTreeSet<String>,
) -> Result<(), String> {
    if frames_created_in_transaction.contains(id) {
        return Ok(());
    }
    ensure_tracking_covers(current, requested_base, "Context lifecycle")?;
    // Creation does not set the lifecycle clock. A stale protection request
    // cannot attach itself to an identity introduced by another transaction.
    if current
        .frames
        .iter()
        .any(|frame| frame.id == id && frame.created_version > requested_base)
    {
        return Err(format!(
            "Context lifecycle MVCC conflict: '{id}' was created after the transaction read version {requested_base}"
        ));
    }
    if current
        .mutation_clocks
        .lifecycle_versions
        .get(id)
        .is_some_and(|version| *version > requested_base)
    {
        return Err(format!(
            "Context lifecycle MVCC conflict: '{}' changed at Mind version {} after the transaction read version {}",
            id,
            current.mutation_clocks.lifecycle_versions[id],
            requested_base
        ));
    }
    Ok(())
}

pub(in crate::orchestrator::context) fn relation_mutation_key(
    subject: &str,
    relation: &str,
    object: &str,
) -> String {
    relation_logical_id(subject, relation, object)
}

pub(in crate::orchestrator::context) fn record_lifecycle_mutation(
    state: &mut MindState,
    id: &str,
    version: u64,
    track_mutations: bool,
) {
    if track_mutations {
        state
            .mutation_clocks
            .lifecycle_versions
            .insert(id.to_string(), version);
    }
}

pub(in crate::orchestrator::context) fn record_relation_mutation(
    state: &mut MindState,
    subject: &str,
    relation: &str,
    object: &str,
    version: u64,
    track_mutations: bool,
) {
    if track_mutations {
        state
            .mutation_clocks
            .relation_versions
            .insert(relation_mutation_key(subject, relation, object), version);
    }
}

pub(in crate::orchestrator::context) fn record_checkpoint_mutation(
    state: &mut MindState,
    id: &str,
    version: u64,
    track_mutations: bool,
) {
    if track_mutations {
        state
            .mutation_clocks
            .checkpoint_versions
            .insert(id.to_string(), version);
    }
}

pub(in crate::orchestrator::context) fn ensure_frame_read_is_current(
    current: &MindState,
    id: &str,
    requested_base: u64,
    frames_created_in_transaction: &BTreeSet<String>,
) -> Result<(), String> {
    if frames_created_in_transaction.contains(id) {
        return Ok(());
    }
    let Some(frame) = current.frames.iter().find(|frame| frame.id == id) else {
        // Observation IDs are immutable Event references and are validated by
        // the normal transaction application path after rebase.
        return Ok(());
    };
    if frame.created_version > requested_base || frame.updated_version > requested_base {
        return Err(format!(
            "Frame MVCC conflict: source Frame '{}' changed to r{} at version {} after the transaction read Mind version {}; reread it and perform a semantic merge",
            id, frame.revision, frame.updated_version, requested_base
        ));
    }
    Ok(())
}

pub(in crate::orchestrator::context) fn ensure_frame_write_is_current(
    current: &MindState,
    id: &str,
    requested_base: u64,
    frames_created_in_transaction: &BTreeSet<String>,
) -> Result<(), String> {
    if frames_created_in_transaction.contains(id) {
        return Ok(());
    }
    let frame = current
        .frames
        .iter()
        .find(|frame| frame.id == id)
        .ok_or_else(|| {
            format!(
                "Frame MVCC conflict: revise target '{}' no longer exists",
                id
            )
        })?;
    if frame.created_version > requested_base || frame.updated_version > requested_base {
        return Err(format!(
            "Frame MVCC conflict: target Frame '{}' changed to r{} at version {} after the transaction read Mind version {}; reread it and perform a semantic merge",
            id, frame.revision, frame.updated_version, requested_base
        ));
    }
    if current
        .retiring
        .get(id)
        .is_some_and(|retirement| retirement.generation > requested_base)
    {
        return Err(format!(
            "Frame MVCC conflict: target Frame '{}' entered retiring state after Mind version {}; decide from the latest lifecycle state",
            id, requested_base
        ));
    }
    Ok(())
}

#[derive(Debug, Clone, Copy)]
pub(in crate::orchestrator::context) struct FrameRetirementPolicy {
    pub(in crate::orchestrator::context) staged: bool,
    pub(in crate::orchestrator::context) cognitive_tick: u64,
    pub(in crate::orchestrator::context) cooling_ticks: u64,
}

impl FrameRetirementPolicy {
    pub(in crate::orchestrator::context) fn legacy_immediate() -> Self {
        Self {
            staged: false,
            cognitive_tick: 0,
            cooling_ticks: 0,
        }
    }

    pub(in crate::orchestrator::context) fn cognitive(
        cognitive_tick: u64,
        cooling_ticks: u64,
    ) -> Self {
        Self {
            staged: true,
            cognitive_tick,
            cooling_ticks,
        }
    }
}

#[cfg(test)]
pub(in crate::orchestrator::context) fn apply_parsed_transaction(
    current: &MindState,
    tx: &ParsedTransaction,
    observation_ids: &HashSet<String>,
) -> Result<(MindState, Vec<ContextChange>), String> {
    apply_parsed_transaction_with_policy(
        current,
        tx,
        observation_ids,
        FrameRetirementPolicy::legacy_immediate(),
    )
}

#[derive(Debug, Clone, Default)]
pub(in crate::orchestrator::context) struct ContextSourceOrigin {
    pub(in crate::orchestrator::context) principal_id: Option<String>,
    pub(in crate::orchestrator::context) session_id: Option<String>,
}

#[derive(Debug, Default)]
pub(in crate::orchestrator::context) struct FrameFormationContext<'a> {
    pub(in crate::orchestrator::context) enabled: bool,
    pub(in crate::orchestrator::context) formed_principal_id: Option<&'a str>,
    pub(in crate::orchestrator::context) formed_session_id: Option<&'a str>,
    pub(in crate::orchestrator::context) observation_origins:
        Option<&'a HashMap<String, ContextSourceOrigin>>,
}

pub(in crate::orchestrator::context) fn direct_frame_provenance(
    formation: &FrameFormationContext<'_>,
) -> FrameIdentityProvenance {
    if !formation.enabled {
        return FrameIdentityProvenance::default();
    }
    FrameIdentityProvenance {
        formed_principal_id: formation.formed_principal_id.map(ToOwned::to_owned),
        formed_session_id: formation.formed_session_id.map(ToOwned::to_owned),
        state: FrameProvenanceState::Unattributed,
        ..Default::default()
    }
}

pub(in crate::orchestrator::context) fn derived_frame_provenance(
    state: &MindState,
    sources: &[String],
    formation: &FrameFormationContext<'_>,
) -> FrameIdentityProvenance {
    if !formation.enabled {
        return FrameIdentityProvenance::default();
    }
    let mut principal_ids = BTreeSet::new();
    let mut session_ids = BTreeSet::new();
    for source in sources {
        if let Some(origin) = formation
            .observation_origins
            .and_then(|origins| origins.get(source))
        {
            if let Some(principal_id) = &origin.principal_id {
                principal_ids.insert(principal_id.clone());
            }
            if let Some(session_id) = &origin.session_id {
                session_ids.insert(session_id.clone());
            }
            continue;
        }
        let Some(frame) = state.frames.iter().find(|frame| frame.id == *source) else {
            continue;
        };
        principal_ids.extend(frame.provenance.source_principal_ids.iter().cloned());
        session_ids.extend(frame.provenance.source_session_ids.iter().cloned());
        // A directly created Frame has no evidence sources of its own. When it
        // becomes evidence for another Frame, its formation site is the best
        // Runtime-known causal origin and must not be lost.
        if frame.provenance.source_principal_ids.is_empty() {
            if let Some(principal_id) = &frame.provenance.formed_principal_id {
                principal_ids.insert(principal_id.clone());
            }
        }
        if frame.provenance.source_session_ids.is_empty() {
            if let Some(session_id) = &frame.provenance.formed_session_id {
                session_ids.insert(session_id.clone());
            }
        }
    }
    let attributed = !principal_ids.is_empty() || !session_ids.is_empty();
    FrameIdentityProvenance {
        formed_principal_id: formation.formed_principal_id.map(ToOwned::to_owned),
        formed_session_id: formation.formed_session_id.map(ToOwned::to_owned),
        source_principal_ids: principal_ids.into_iter().collect(),
        source_session_ids: session_ids.into_iter().collect(),
        state: if attributed {
            FrameProvenanceState::Attributed
        } else {
            FrameProvenanceState::Unknown
        },
    }
}

#[cfg(test)]
pub(in crate::orchestrator::context) fn apply_parsed_transaction_with_policy(
    current: &MindState,
    tx: &ParsedTransaction,
    observation_ids: &HashSet<String>,
    retirement_policy: FrameRetirementPolicy,
) -> Result<(MindState, Vec<ContextChange>), String> {
    apply_parsed_transaction_with_policy_and_provenance(
        current,
        tx,
        observation_ids,
        retirement_policy,
        &FrameFormationContext::default(),
        true,
    )
}

#[derive(Debug)]
pub(in crate::orchestrator::context) struct AppliedContextTransition {
    pub(in crate::orchestrator::context) next: MindState,
    pub(in crate::orchestrator::context) changes: Vec<ContextChange>,
    pub(in crate::orchestrator::context) mutations: Vec<ContextStateMutation>,
}

#[derive(Debug)]
pub(in crate::orchestrator::context) struct ContextMutationAccumulator<'a> {
    pub(in crate::orchestrator::context) baseline: &'a MindState,
    pub(in crate::orchestrator::context) writes:
        BTreeMap<(ContextCollection, String), ContextStateMutation>,
    pub(in crate::orchestrator::context) orders: BTreeMap<ContextCollection, Vec<String>>,
    pub(in crate::orchestrator::context) broad_replace: bool,
}

impl<'a> ContextMutationAccumulator<'a> {
    pub(in crate::orchestrator::context) fn new(baseline: &'a MindState) -> Self {
        Self {
            baseline,
            writes: BTreeMap::new(),
            orders: BTreeMap::new(),
            broad_replace: false,
        }
    }

    pub(in crate::orchestrator::context) fn upsert(
        &mut self,
        value: ContextNodeValue,
        order: Option<u64>,
    ) {
        let collection = value.collection();
        let logical_id = value.logical_id();
        self.writes.insert(
            (collection, logical_id.clone()),
            ContextStateMutation::Upsert { value, order },
        );
    }

    pub(in crate::orchestrator::context) fn upsert_ordered(
        &mut self,
        value: ContextNodeValue,
        order: usize,
    ) -> Result<(), String> {
        let collection = value.collection();
        self.upsert(
            value,
            Some(
                u64::try_from(order)
                    .map_err(|_| format!("{} order exceeds u64", collection.as_str()))?,
            ),
        );
        Ok(())
    }

    pub(in crate::orchestrator::context) fn remove(
        &mut self,
        collection: ContextCollection,
        logical_id: impl Into<String>,
    ) {
        let logical_id = logical_id.into();
        let key = (collection, logical_id.clone());
        if baseline_contains_context_record(self.baseline, collection, &logical_id) {
            self.writes.insert(
                key,
                ContextStateMutation::Remove {
                    collection,
                    logical_id,
                },
            );
        } else {
            // A record created and then removed inside one transaction has no
            // durable net effect and must not become a remove of a row which
            // never existed at the transaction fence.
            self.writes.remove(&key);
        }
    }

    pub(in crate::orchestrator::context) fn set_order(
        &mut self,
        collection: ContextCollection,
        logical_ids: Vec<String>,
    ) {
        if baseline_context_order(self.baseline, collection).as_deref()
            == Some(logical_ids.as_slice())
        {
            self.orders.remove(&collection);
        } else {
            self.orders.insert(collection, logical_ids);
        }
    }

    pub(in crate::orchestrator::context) fn mark_broad_replace(&mut self) {
        self.broad_replace = true;
    }

    pub(in crate::orchestrator::context) fn finish(
        self,
        next: &MindState,
    ) -> Result<Vec<ContextStateMutation>, String> {
        if self.broad_replace {
            return Ok(vec![ContextStateMutation::ReplaceMind {
                state: next.clone(),
            }]);
        }
        let mut mutations = self.writes.into_values().collect::<Vec<_>>();
        mutations.extend(self.orders.into_iter().map(|(collection, logical_ids)| {
            ContextStateMutation::SetOrder {
                collection,
                logical_ids,
            }
        }));
        Ok(mutations)
    }
}

pub(in crate::orchestrator::context) fn baseline_contains_context_record(
    state: &MindState,
    collection: ContextCollection,
    logical_id: &str,
) -> bool {
    match collection {
        ContextCollection::Frame => state.frames.iter().any(|frame| frame.id == logical_id),
        ContextCollection::Relation => state
            .relations
            .iter()
            .any(|relation| context_relation_identity(relation) == logical_id),
        ContextCollection::Retired => state.retired.contains(logical_id),
        ContextCollection::Retiring => state.retiring.contains_key(logical_id),
        ContextCollection::Protected => state.protected.contains(logical_id),
        ContextCollection::Checkpoint => state
            .checkpoints
            .iter()
            .any(|checkpoint| checkpoint.id == logical_id),
        ContextCollection::MutationClocks => logical_id == "mutation-clocks",
    }
}

pub(in crate::orchestrator::context) fn baseline_context_order(
    state: &MindState,
    collection: ContextCollection,
) -> Option<Vec<String>> {
    match collection {
        ContextCollection::Frame => {
            Some(state.frames.iter().map(|frame| frame.id.clone()).collect())
        }
        ContextCollection::Relation => Some(
            state
                .relations
                .iter()
                .map(context_relation_identity)
                .collect(),
        ),
        ContextCollection::Checkpoint => Some(
            state
                .checkpoints
                .iter()
                .map(|checkpoint| checkpoint.id.clone())
                .collect(),
        ),
        _ => None,
    }
}

/// Transitional semantic oracle for the native Context Mutation protocol.
///
/// This compiler exists once in the Context domain and is shared by every
/// Store. Backends never receive two full snapshots and never infer their own
/// diff. The transaction applicator will emit these records directly; this
/// compiler then remains as an independent conformance oracle.
pub(in crate::orchestrator::context) fn apply_parsed_transaction_with_policy_and_provenance_planned(
    current: &MindState,
    tx: &ParsedTransaction,
    observation_ids: &HashSet<String>,
    retirement_policy: FrameRetirementPolicy,
    formation: &FrameFormationContext<'_>,
    track_mutations: bool,
) -> Result<AppliedContextTransition, String> {
    apply_parsed_transaction_with_policy_and_provenance_native(
        current,
        tx,
        observation_ids,
        retirement_policy,
        formation,
        track_mutations,
    )
}

#[cfg(test)]
pub(in crate::orchestrator::context) fn compile_context_state_mutations(
    current: &MindState,
    next: &MindState,
    changes: &[ContextChange],
) -> Result<Vec<ContextStateMutation>, String> {
    if changes.iter().any(|change| change.operation == "rollback") {
        return Ok(vec![ContextStateMutation::ReplaceMind {
            state: next.clone(),
        }]);
    }

    let operations = changes
        .iter()
        .map(|change| change.operation.as_str())
        .collect::<HashSet<_>>();
    let mut mutations = Vec::new();

    let changed_frame_ids = changes
        .iter()
        .filter(|change| matches!(change.operation.as_str(), "create" | "derive" | "revise"))
        .map(|change| change.target.as_str())
        .collect::<BTreeSet<_>>();
    for frame_id in changed_frame_ids {
        let (order, frame) = next
            .frames
            .iter()
            .enumerate()
            .find(|(_, frame)| frame.id == frame_id)
            .ok_or_else(|| {
                format!(
                    "Context Mutation compiler cannot find changed Frame '{frame_id}' in the next Mind"
                )
            })?;
        mutations.push(ContextStateMutation::Upsert {
            value: ContextNodeValue::Frame(frame.clone()),
            order: Some(u64::try_from(order).map_err(|_| "Frame order exceeds u64")?),
        });
    }
    if operations.contains("place") {
        mutations.push(ContextStateMutation::SetOrder {
            collection: ContextCollection::Frame,
            logical_ids: next.frames.iter().map(|frame| frame.id.clone()).collect(),
        });
    }

    if operations.contains("relate") || operations.contains("unrelate") {
        let current_relations = current
            .relations
            .iter()
            .map(|relation| (context_relation_identity(relation), relation))
            .collect::<BTreeMap<_, _>>();
        let next_relations = next
            .relations
            .iter()
            .map(|relation| (context_relation_identity(relation), relation))
            .collect::<BTreeMap<_, _>>();
        for logical_id in current_relations.keys() {
            if !next_relations.contains_key(logical_id) {
                mutations.push(ContextStateMutation::Remove {
                    collection: ContextCollection::Relation,
                    logical_id: logical_id.clone(),
                });
            }
        }
        for (logical_id, relation) in &next_relations {
            if current_relations.get(logical_id).copied() != Some(*relation) {
                let order = next
                    .relations
                    .iter()
                    .position(|candidate| candidate == *relation)
                    .ok_or("new relation disappeared while compiling Context Mutation")?;
                mutations.push(ContextStateMutation::Upsert {
                    value: ContextNodeValue::Relation((*relation).clone()),
                    order: Some(u64::try_from(order).map_err(|_| "Relation order exceeds u64")?),
                });
            }
        }
        mutations.push(ContextStateMutation::SetOrder {
            collection: ContextCollection::Relation,
            logical_ids: next
                .relations
                .iter()
                .map(context_relation_identity)
                .collect(),
        });
    }

    let lifecycle_changed = changes.iter().any(|change| {
        matches!(
            change.operation.as_str(),
            "revise"
                | "retire"
                | "restore"
                | "retire-frame-requested"
                | "retire-frame-existing"
                | "retire-frame-finalized"
                | "finalize-retirement-stale"
                | "protect"
                | "unprotect"
        )
    });
    if lifecycle_changed {
        compile_set_mutations(
            &mut mutations,
            ContextCollection::Retired,
            &current.retired,
            &next.retired,
        );
        compile_map_mutations(
            &mut mutations,
            ContextCollection::Retiring,
            &current.retiring,
            &next.retiring,
        )?;
        compile_set_mutations(
            &mut mutations,
            ContextCollection::Protected,
            &current.protected,
            &next.protected,
        );
    }

    if operations.contains("checkpoint") || operations.contains("drop-checkpoint") {
        let current_checkpoints = current
            .checkpoints
            .iter()
            .map(|checkpoint| (checkpoint.id.as_str(), checkpoint))
            .collect::<BTreeMap<_, _>>();
        let next_checkpoints = next
            .checkpoints
            .iter()
            .map(|checkpoint| (checkpoint.id.as_str(), checkpoint))
            .collect::<BTreeMap<_, _>>();
        for logical_id in current_checkpoints.keys() {
            if !next_checkpoints.contains_key(logical_id) {
                mutations.push(ContextStateMutation::Remove {
                    collection: ContextCollection::Checkpoint,
                    logical_id: (*logical_id).to_string(),
                });
            }
        }
        for (logical_id, checkpoint) in &next_checkpoints {
            if current_checkpoints.get(logical_id).copied() != Some(*checkpoint) {
                let order = next
                    .checkpoints
                    .iter()
                    .position(|candidate| candidate.id == **logical_id)
                    .ok_or("new checkpoint disappeared while compiling Context Mutation")?;
                mutations.push(ContextStateMutation::Upsert {
                    value: ContextNodeValue::Checkpoint((*checkpoint).clone()),
                    order: Some(u64::try_from(order).map_err(|_| "Checkpoint order exceeds u64")?),
                });
            }
        }
        if operations.contains("drop-checkpoint") {
            mutations.push(ContextStateMutation::SetOrder {
                collection: ContextCollection::Checkpoint,
                logical_ids: next
                    .checkpoints
                    .iter()
                    .map(|checkpoint| checkpoint.id.clone())
                    .collect(),
            });
        }
    }

    if current.mutation_clocks != next.mutation_clocks {
        mutations.push(ContextStateMutation::Upsert {
            value: ContextNodeValue::MutationClocks(next.mutation_clocks.clone()),
            order: None,
        });
    }
    Ok(mutations)
}

pub(in crate::orchestrator::context) fn context_relation_identity(
    relation: &ContextRelation,
) -> String {
    relation_mutation_key(&relation.subject, &relation.relation, &relation.object)
}

#[cfg(test)]
pub(in crate::orchestrator::context) fn compile_set_mutations(
    output: &mut Vec<ContextStateMutation>,
    collection: ContextCollection,
    current: &BTreeSet<String>,
    next: &BTreeSet<String>,
) {
    output.extend(
        current
            .difference(next)
            .map(|logical_id| ContextStateMutation::Remove {
                collection,
                logical_id: logical_id.clone(),
            }),
    );
    output.extend(
        next.difference(current)
            .map(|logical_id| ContextStateMutation::Upsert {
                value: match collection {
                    ContextCollection::Retired => ContextNodeValue::Retired(logical_id.clone()),
                    ContextCollection::Protected => ContextNodeValue::Protected(logical_id.clone()),
                    _ => unreachable!("set mutation used for a non-set Context collection"),
                },
                order: None,
            }),
    );
}

#[cfg(test)]
pub(in crate::orchestrator::context) fn compile_map_mutations(
    output: &mut Vec<ContextStateMutation>,
    collection: ContextCollection,
    current: &BTreeMap<String, FrameRetirement>,
    next: &BTreeMap<String, FrameRetirement>,
) -> Result<(), String> {
    if collection != ContextCollection::Retiring {
        return Err("map mutation compiler only supports retiring records".to_string());
    }
    for logical_id in current.keys() {
        if !next.contains_key(logical_id) {
            output.push(ContextStateMutation::Remove {
                collection,
                logical_id: logical_id.clone(),
            });
        }
    }
    for (logical_id, value) in next {
        if current.get(logical_id) != Some(value) {
            output.push(ContextStateMutation::Upsert {
                value: ContextNodeValue::Retiring(value.clone()),
                order: None,
            });
        }
    }
    Ok(())
}

pub(in crate::orchestrator::context) fn apply_parsed_transaction_with_policy_and_provenance(
    current: &MindState,
    tx: &ParsedTransaction,
    observation_ids: &HashSet<String>,
    retirement_policy: FrameRetirementPolicy,
    formation: &FrameFormationContext<'_>,
    track_mutations: bool,
) -> Result<(MindState, Vec<ContextChange>), String> {
    let applied = apply_parsed_transaction_with_policy_and_provenance_native(
        current,
        tx,
        observation_ids,
        retirement_policy,
        formation,
        track_mutations,
    )?;
    Ok((applied.next, applied.changes))
}

pub(in crate::orchestrator::context) fn apply_parsed_transaction_with_policy_and_provenance_native(
    current: &MindState,
    tx: &ParsedTransaction,
    observation_ids: &HashSet<String>,
    retirement_policy: FrameRetirementPolicy,
    formation: &FrameFormationContext<'_>,
    track_mutations: bool,
) -> Result<AppliedContextTransition, String> {
    if current.version != tx.base_version {
        return Err(format!(
            "Context version conflict: the transaction is based on version {}, but the current version is {}. Read the latest kernel.version and submit again.",
            tx.base_version, current.version
        ));
    }

    let mut next = current.clone();
    let mut mutations = ContextMutationAccumulator::new(current);
    let next_version = current.version + 1;
    if track_mutations && next.mutation_clocks.tracking_started_version.is_none() {
        next.mutation_clocks.tracking_started_version = Some(current.version);
    }
    let mut changes = Vec::new();

    for operation in &tx.operations {
        let op = as_list(operation, "context operation")?;
        let name = atom_at(op, 0, "operation name")?;
        match name {
            "create" => {
                if op.len() != 3 {
                    return Err(
                        "failed to normalize create BODY; expected (create ID BODY)".to_string()
                    );
                }
                let id = validated_id(atom_at(op, 1, "frame id")?)?;
                ensure_unknown(&next, observation_ids, id)?;
                let body = canonical_body(&op[2])?;
                next.frames.push(ContextFrame {
                    id: id.to_string(),
                    body,
                    sources: Vec::new(),
                    provenance: direct_frame_provenance(formation),
                    revision: 1,
                    created_version: next_version,
                    updated_version: next_version,
                });
                let frame_order = next.frames.len() - 1;
                mutations.upsert_ordered(
                    ContextNodeValue::Frame(
                        next.frames
                            .last()
                            .ok_or("created Frame disappeared before mutation emission")?
                            .clone(),
                    ),
                    frame_order,
                )?;
                if track_mutations {
                    next.mutation_clocks.frame_order_version = next_version;
                }
                changes.push(change("create", id, None));
            }
            "derive" => {
                if op.len() != 4 {
                    return Err(
                        "failed to normalize derive BODY; expected (derive ID (from SOURCE...) BODY)"
                            .to_string(),
                    );
                }
                let id = validated_id(atom_at(op, 1, "frame id")?)?;
                ensure_unknown(&next, observation_ids, id)?;
                let sources = parse_sources(&op[2])?;
                ensure_sources_exist(&next, observation_ids, &sources)?;
                let body = canonical_body(&op[3])?;
                let provenance = derived_frame_provenance(&next, &sources, formation);
                next.frames.push(ContextFrame {
                    id: id.to_string(),
                    body,
                    sources: sources.clone(),
                    provenance,
                    revision: 1,
                    created_version: next_version,
                    updated_version: next_version,
                });
                let frame_order = next.frames.len() - 1;
                mutations.upsert_ordered(
                    ContextNodeValue::Frame(
                        next.frames
                            .last()
                            .ok_or("derived Frame disappeared before mutation emission")?
                            .clone(),
                    ),
                    frame_order,
                )?;
                if track_mutations {
                    next.mutation_clocks.frame_order_version = next_version;
                }
                changes.push(change("derive", id, Some(sources.join(","))));
            }
            "revise" => {
                if op.len() != 3 && op.len() != 4 {
                    return Err(
                        "failed to normalize revise BODY; expected (revise ID BODY) or (revise ID (from SOURCE...) BODY)"
                            .to_string(),
                    );
                }
                let id = validated_id(atom_at(op, 1, "frame id")?)?;
                if next.retired.contains(id) {
                    return Err(format!(
                        "frame '{}' is retired; restore it before revising",
                        id
                    ));
                }
                let cancelled_retirement = next.retiring.remove(id).is_some();
                let (sources, body_expr) = if op.len() == 4 {
                    let sources = parse_sources(&op[2])?;
                    ensure_sources_exist(&next, observation_ids, &sources)?;
                    (Some(sources), &op[3])
                } else {
                    (None, &op[2])
                };
                let body = canonical_body(body_expr)?;
                let revised_provenance = sources
                    .as_ref()
                    .map(|sources| derived_frame_provenance(&next, sources, formation));
                let frame = next
                    .frames
                    .iter_mut()
                    .find(|frame| frame.id == id)
                    .ok_or_else(|| format!("revise target '{}' is not an existing frame", id))?;
                frame.body = body;
                if let Some(sources) = sources {
                    frame.sources = sources;
                }
                if let Some(provenance) = revised_provenance {
                    // Revision changes evidence lineage but not the original
                    // site where this stable Frame identity was formed.
                    let formed_principal_id = frame.provenance.formed_principal_id.clone();
                    let formed_session_id = frame.provenance.formed_session_id.clone();
                    frame.provenance = provenance;
                    frame.provenance.formed_principal_id = formed_principal_id;
                    frame.provenance.formed_session_id = formed_session_id;
                }
                frame.revision += 1;
                frame.updated_version = next_version;
                let frame_revision = frame.revision;
                let frame_index = next
                    .frames
                    .iter()
                    .position(|frame| frame.id == id)
                    .ok_or_else(|| {
                        format!("revised Frame '{id}' disappeared before mutation emission")
                    })?;
                mutations.upsert_ordered(
                    ContextNodeValue::Frame(next.frames[frame_index].clone()),
                    frame_index,
                )?;
                if cancelled_retirement {
                    mutations.remove(ContextCollection::Retiring, id);
                    record_lifecycle_mutation(&mut next, id, next_version, track_mutations);
                }
                changes.push(change(
                    "revise",
                    id,
                    Some(if cancelled_retirement {
                        format!("r{frame_revision}; retirement-cancelled")
                    } else {
                        format!("r{frame_revision}")
                    }),
                ));
            }
            "retire" => {
                let reason = tx
                    .reason
                    .as_ref()
                    .ok_or("retire changes current attention; the transaction must provide (reason \"...\")")?;
                require_min_len(op, 2, "(retire ID...)")?;
                for item in op.iter().skip(1) {
                    let raw_id = as_atom(item, "retire target")?;
                    let id = validated_id(raw_id).map_err(|error| {
                        format!(
                            "retire arguments must be Context IDs; reason must be written at transaction level as (reason \"...\"), not inside retire. {error}"
                        )
                    })?;
                    ensure_known(&next, observation_ids, id).map_err(|error| {
                        format!(
                            "{error}. If this argument describes the retirement reason, move it to transaction-level (reason \"...\")"
                        )
                    })?;
                    if next.protected.contains(id) {
                        return Err(format!(
                            "'{}' is protected; explicitly unprotect it before retiring it",
                            id
                        ));
                    }
                    let is_frame = next.frames.iter().any(|frame| frame.id == id);
                    if retirement_policy.staged && is_frame {
                        if next.retired.contains(id) {
                            return Err(format!("frame '{}' is already retired", id));
                        }
                        if let Some(existing) = next.retiring.get(id) {
                            changes.push(change(
                                "retire-frame-existing",
                                id,
                                Some(format!(
                                    "eligible-at-tick={}; reason={}",
                                    existing.eligible_at_tick, existing.reason
                                )),
                            ));
                            continue;
                        }
                        let frame = next
                            .frames
                            .iter()
                            .find(|frame| frame.id == id)
                            .ok_or_else(|| format!("frame '{}' does not exist", id))?;
                        let eligible_at_tick = retirement_policy
                            .cognitive_tick
                            .saturating_add(retirement_policy.cooling_ticks);
                        next.retiring.insert(
                            id.to_string(),
                            FrameRetirement {
                                frame_id: id.to_string(),
                                requested_frame_revision: frame.revision,
                                requested_mind_version: current.version,
                                requested_at_tick: retirement_policy.cognitive_tick,
                                eligible_at_tick,
                                generation: next_version,
                                reason: reason.clone(),
                            },
                        );
                        mutations.upsert(
                            ContextNodeValue::Retiring(next.retiring.get(id).ok_or_else(|| {
                                format!(
                                    "retirement request for '{id}' disappeared before mutation emission"
                                )
                            })?.clone()),
                            None,
                        );
                        record_lifecycle_mutation(&mut next, id, next_version, track_mutations);
                        changes.push(change(
                            "retire-frame-requested",
                            id,
                            Some(format!(
                                "state=retiring; eligible-at-tick={eligible_at_tick}; immediate-token-relief=0"
                            )),
                        ));
                    } else {
                        if next.retired.insert(id.to_string()) {
                            mutations.upsert(ContextNodeValue::Retired(id.to_string()), None);
                            record_lifecycle_mutation(&mut next, id, next_version, track_mutations);
                        }
                        changes.push(change("retire", id, Some(reason.clone())));
                    }
                }
            }
            "restore" => {
                require_min_len(op, 2, "(restore ID...)")?;
                for item in op.iter().skip(1) {
                    let id = validated_id(as_atom(item, "restore target")?)?;
                    ensure_known(&next, observation_ids, id)?;
                    if next.retiring.remove(id).is_some() {
                        mutations.remove(ContextCollection::Retiring, id);
                        record_lifecycle_mutation(&mut next, id, next_version, track_mutations);
                        changes.push(change(
                            "restore",
                            id,
                            Some("retirement-cancelled".to_string()),
                        ));
                        continue;
                    }
                    if !next.retired.remove(id) {
                        return Err(format!("'{}' is not currently retired", id));
                    }
                    mutations.remove(ContextCollection::Retired, id);
                    record_lifecycle_mutation(&mut next, id, next_version, track_mutations);
                    changes.push(change("restore", id, None));
                }
            }
            "finalize-retirement" => {
                require_len(
                    op,
                    5,
                    "(finalize-retirement ID GENERATION FRAME-REVISION ELIGIBLE-TICK)",
                )?;
                if !retirement_policy.staged {
                    return Err(
                        "finalize-retirement requires a cognitive retirement policy".to_string()
                    );
                }
                let id = validated_id(atom_at(op, 1, "frame id")?)?;
                let generation = atom_at(op, 2, "retirement generation")?
                    .parse::<u64>()
                    .map_err(|_| {
                        "retirement generation must be a non-negative integer".to_string()
                    })?;
                let frame_revision = atom_at(op, 3, "frame revision")?
                    .parse::<u64>()
                    .map_err(|_| "frame revision must be a non-negative integer".to_string())?;
                let eligible_at_tick = atom_at(op, 4, "eligible tick")?
                    .parse::<u64>()
                    .map_err(|_| "eligible tick must be a non-negative integer".to_string())?;
                let Some(retirement) = next.retiring.get(id) else {
                    changes.push(change(
                        "finalize-retirement-stale",
                        id,
                        Some("intent-missing".to_string()),
                    ));
                    continue;
                };
                let frame_is_current = next
                    .frames
                    .iter()
                    .any(|frame| frame.id == id && frame.revision == frame_revision);
                if retirement.generation != generation
                    || retirement.requested_frame_revision != frame_revision
                    || retirement.eligible_at_tick != eligible_at_tick
                    || retirement_policy.cognitive_tick < eligible_at_tick
                    || next.protected.contains(id)
                    || !frame_is_current
                {
                    changes.push(change(
                        "finalize-retirement-stale",
                        id,
                        Some("fencing-mismatch".to_string()),
                    ));
                    continue;
                }
                next.retiring.remove(id);
                next.retired.insert(id.to_string());
                mutations.remove(ContextCollection::Retiring, id);
                mutations.upsert(ContextNodeValue::Retired(id.to_string()), None);
                record_lifecycle_mutation(&mut next, id, next_version, track_mutations);
                changes.push(change(
                    "retire-frame-finalized",
                    id,
                    Some(format!(
                        "eligible-at-tick={eligible_at_tick}; state=retired"
                    )),
                ));
            }
            "retire-session" | "restore-session" => {
                if name == "retire-session" && tx.reason.is_none() {
                    return Err(
                        "retire-session changes Session attention; the transaction must provide (reason \"...\")"
                            .to_string(),
                    );
                }
                require_min_len(
                    op,
                    2,
                    "(retire-session SESSION-ID...) / (restore-session SESSION-ID...)",
                )?;
                for item in op.iter().skip(1) {
                    let id = validated_id(as_atom(item, "session id")?)?;
                    changes.push(change(name, id, tx.reason.clone()));
                }
            }
            "protect" | "unprotect" => {
                if name == "unprotect" && tx.reason.is_none() {
                    return Err(
                        "unprotect removes forgetting protection; the transaction must provide (reason \"...\")"
                            .to_string(),
                    );
                }
                require_min_len(op, 2, "(protect ID...) / (unprotect ID...)")?;
                for item in op.iter().skip(1) {
                    let raw_id = as_atom(item, "protection target")?;
                    let id = validated_id(raw_id).map_err(|error| {
                        if name == "unprotect" {
                            format!(
                                "unprotect arguments must be Context IDs; reason must be written at transaction level as (reason \"...\"). {error}"
                            )
                        } else {
                            error
                        }
                    })?;
                    ensure_known(&next, observation_ids, id).map_err(|error| {
                        if name == "unprotect" {
                            format!(
                                "{error}. If this argument describes why protection is being removed, move it to transaction-level (reason \"...\")"
                            )
                        } else {
                            error
                        }
                    })?;
                    if name == "protect" {
                        let retirement_cancelled = next.retiring.remove(id).is_some();
                        let protection_added = next.protected.insert(id.to_string());
                        if retirement_cancelled {
                            mutations.remove(ContextCollection::Retiring, id);
                        }
                        if protection_added {
                            mutations.upsert(ContextNodeValue::Protected(id.to_string()), None);
                        }
                        let changed = retirement_cancelled || protection_added;
                        if changed {
                            record_lifecycle_mutation(&mut next, id, next_version, track_mutations);
                        }
                    } else if !next.protected.remove(id) {
                        return Err(format!("'{}' is not currently protected", id));
                    } else {
                        mutations.remove(ContextCollection::Protected, id);
                        record_lifecycle_mutation(&mut next, id, next_version, track_mutations);
                    }
                    changes.push(change(name, id, tx.reason.clone()));
                }
            }
            "place" => {
                require_len(
                    op,
                    3,
                    "(place FRAME first|last|(before FRAME)|(after FRAME))",
                )?;
                let id = validated_id(atom_at(op, 1, "frame id")?)?;
                place_frame(&mut next, id, &op[2])?;
                mutations.set_order(
                    ContextCollection::Frame,
                    next.frames.iter().map(|frame| frame.id.clone()).collect(),
                );
                if track_mutations {
                    next.mutation_clocks.frame_order_version = next_version;
                }
                changes.push(change("place", id, Some(op[2].to_string())));
            }
            "relate" | "unrelate" => {
                require_len(
                    op,
                    4,
                    "(relate SUBJECT RELATION OBJECT) / (unrelate SUBJECT RELATION OBJECT)",
                )?;
                if name == "unrelate" && tx.reason.is_none() {
                    return Err(
                        "unrelate removes an existing semantic relation; the transaction must provide (reason \"...\")"
                            .to_string(),
                    );
                }
                let subject = validated_id(atom_at(op, 1, "relation subject")?)?;
                let relation = validated_id(atom_at(op, 2, "relation name")?)?;
                let object = validated_id(atom_at(op, 3, "relation object")?)?;
                let relation_id = relation_mutation_key(subject, relation, object);
                ensure_known(&next, observation_ids, subject)?;
                ensure_known(&next, observation_ids, object)?;
                let existing = next.relations.iter().position(|candidate| {
                    candidate.subject == subject
                        && candidate.relation == relation
                        && candidate.object == object
                });
                if name == "relate" {
                    if existing.is_some() {
                        return Err(format!(
                            "relation '{} {} {}' already exists",
                            subject, relation, object
                        ));
                    }
                    next.relations.push(ContextRelation {
                        subject: subject.to_string(),
                        relation: relation.to_string(),
                        object: object.to_string(),
                        created_version: next_version,
                    });
                    let relation_order = next.relations.len() - 1;
                    mutations.upsert_ordered(
                        ContextNodeValue::Relation(
                            next.relations
                                .last()
                                .ok_or("created Relation disappeared before mutation emission")?
                                .clone(),
                        ),
                        relation_order,
                    )?;
                } else if let Some(index) = existing {
                    next.relations.remove(index);
                    mutations.remove(ContextCollection::Relation, &relation_id);
                } else {
                    return Err(format!(
                        "relation '{} {} {}' does not exist and cannot be removed",
                        subject, relation, object
                    ));
                }
                mutations.set_order(
                    ContextCollection::Relation,
                    next.relations
                        .iter()
                        .map(context_relation_identity)
                        .collect(),
                );
                record_relation_mutation(
                    &mut next,
                    subject,
                    relation,
                    object,
                    next_version,
                    track_mutations,
                );
                changes.push(change(
                    name,
                    subject,
                    Some(format!("{} {}", relation, object)),
                ));
            }
            "checkpoint" => {
                require_len(op, 2, "(checkpoint ID)")?;
                let id = validated_id(atom_at(op, 1, "checkpoint id")?)?;
                if next
                    .checkpoints
                    .iter()
                    .any(|checkpoint| checkpoint.id == id)
                    || next.frames.iter().any(|frame| frame.id == id)
                    || observation_ids.contains(id)
                {
                    return Err(format!("Checkpoint ID '{}' already exists", id));
                }
                next.checkpoints.push(MindCheckpoint {
                    id: id.to_string(),
                    frames: next.frames.clone(),
                    relations: next.relations.clone(),
                    retired: next.retired.clone(),
                    retiring: next.retiring.clone(),
                    protected: next.protected.clone(),
                    created_version: next_version,
                });
                let checkpoint_order = next.checkpoints.len() - 1;
                mutations.upsert_ordered(
                    ContextNodeValue::Checkpoint(
                        next.checkpoints
                            .last()
                            .ok_or("created Checkpoint disappeared before mutation emission")?
                            .clone(),
                    ),
                    checkpoint_order,
                )?;
                record_checkpoint_mutation(&mut next, id, next_version, track_mutations);
                changes.push(change(
                    "checkpoint",
                    id,
                    Some(format!("frames={}", next.frames.len())),
                ));
            }
            "rollback" => {
                require_len(op, 2, "(rollback CHECKPOINT_ID)")?;
                let reason = tx
                    .reason
                    .as_ref()
                    .ok_or("rollback restores an earlier Mind; the transaction must provide (reason \"...\")")?;
                let id = validated_id(atom_at(op, 1, "checkpoint id")?)?;
                let checkpoint = next
                    .checkpoints
                    .iter()
                    .find(|checkpoint| checkpoint.id == id)
                    .cloned()
                    .ok_or_else(|| format!("checkpoint '{}' does not exist", id))?;
                next.frames = checkpoint.frames;
                next.relations = checkpoint.relations;
                next.retired = checkpoint.retired;
                next.retiring = checkpoint.retiring;
                next.protected = checkpoint.protected;
                if track_mutations {
                    next.mutation_clocks.global_barrier_version = next_version;
                }
                mutations.mark_broad_replace();
                changes.push(change("rollback", id, Some(reason.clone())));
            }
            "drop-checkpoint" => {
                require_min_len(op, 2, "(drop-checkpoint ID...)")?;
                let reason = tx
                    .reason
                    .as_ref()
                    .ok_or("drop-checkpoint deletes a recovery point; the transaction must provide (reason \"...\")")?;
                for item in op.iter().skip(1) {
                    let id = validated_id(as_atom(item, "checkpoint id")?)?;
                    let index = next
                        .checkpoints
                        .iter()
                        .position(|checkpoint| checkpoint.id == id)
                        .ok_or_else(|| format!("checkpoint '{}' does not exist", id))?;
                    next.checkpoints.remove(index);
                    mutations.remove(ContextCollection::Checkpoint, id);
                    record_checkpoint_mutation(&mut next, id, next_version, track_mutations);
                    changes.push(change("drop-checkpoint", id, Some(reason.clone())));
                }
                mutations.set_order(
                    ContextCollection::Checkpoint,
                    next.checkpoints
                        .iter()
                        .map(|checkpoint| checkpoint.id.clone())
                        .collect(),
                );
            }
            other => {
                return Err(format!(
                    "unknown Context primitive '{}'. Supported primitives are create/derive/revise/retire/restore/retire-session/restore-session/protect/unprotect/place/relate/unrelate/checkpoint/rollback/drop-checkpoint",
                    other
                ));
            }
        }
    }

    if retirement_policy.staged {
        let retiring_ids = next.retiring.keys().cloned().collect::<Vec<_>>();
        for target in retiring_ids {
            let successor = next.relations.iter().find_map(|relation| {
                (relation.relation == "supersedes" && relation.object == target)
                    .then(|| {
                        next.frames.iter().find(|frame| {
                            frame.id == relation.subject
                                && frame.sources.iter().any(|source| source == &target)
                                && !next.retired.contains(&frame.id)
                        })
                    })
                    .flatten()
            });
            if let Some(successor) = successor {
                let successor_id = successor.id.clone();
                next.retiring.remove(&target);
                next.retired.insert(target.clone());
                mutations.remove(ContextCollection::Retiring, &target);
                mutations.upsert(ContextNodeValue::Retired(target.clone()), None);
                record_lifecycle_mutation(&mut next, &target, next_version, track_mutations);
                changes.push(change(
                    "retire-frame-finalized",
                    &target,
                    Some(format!("successor={successor_id}; state=retired")),
                ));
            }
        }
    }

    if current.mutation_clocks != next.mutation_clocks {
        mutations.upsert(
            ContextNodeValue::MutationClocks(next.mutation_clocks.clone()),
            None,
        );
    }
    next.version = next_version;
    let emitted = mutations.finish(&next)?;
    Ok(AppliedContextTransition {
        next,
        changes,
        mutations: emitted,
    })
}
