use super::*;

fn observation(n: u64, session: &str) -> PromptCacheStructuredDelta {
    PromptCacheStructuredDelta {
        source_sequence: n,
        observation_id: format!("m{n}"),
        source_observation_id: None,
        covered_assistant_call_id: None,
        kind: PromptCacheDeltaKind::Observation,
        text: format!("(context-delta (operation append-inbox-observation) (inbox-append (observation (ref @e{n}) (session {session}) (principal p) (kind session_message) (topic chat/user_message) (content (text proof{n})))))"),
    }
}

fn directory(i: u64, live: bool) -> String {
    let status = if live {
        "(active-activations peer)"
    } else {
        ""
    };
    format!("(session-directory
        (session (id a) (last-activity now) (active-activations act{i}))
        (session (id b) (projection full) (principals p) (last-activity 2026-01-01T00:00:0{i}Z) {status}))")
}

fn entry(i: u64, peer: Option<u64>) -> PromptCacheStructuredDelta {
    let mut record = prompt_cache_turn_entry_delta(&format!("m{i}"), &format!("act{i}"), i, vec![]);
    let row = peer.map(|n| format!("(thread (id other) (session b) (root-turn m{n}) (kind dialogue_turn) (phase running) (lifecycle open) (executor self) (delivery none) (supervisor dialogue-router))")).unwrap_or_default();
    let activation = peer.map(|n| format!("(activation (id peer) (session b) (root-turn @e{n}) (thread-kind dialogue_turn) (thread-id b) (status running) (root-input preview{n}))")).unwrap_or_default();
    let count = if peer.is_some() { 2 } else { 1 };
    let dir = directory(i, peer.is_some());
    record.text = format!("(context-delta (operation set-active-evaluation) {dir}
        (kernel (cognitive-clock (tick {i}))
         (current-activation (id act{i}) (session a) (root-turn (event @e{i}) (kind chat/user_message) (id m{i}))
          (trigger (event @e{i}) (kind chat/user_message)) (signal-batch (signal (kind chat/user_message) (observation-ref @e{i}))))
         (thread-scheduler (threads {row}
           (thread (id mine{i}) (session a) (root-turn m{i}) (kind dialogue_turn) (lifecycle open) (phase running) (revision 1) (executor self) (delivery none) (supervisor dialogue-router) (supervision (generation 1))))
           (thread-groups) (queue))
         (in-flight-activations {count}) (concurrent-activations {activation})
         (wake (cause user-message) (event @e{i}) (visible-in-inbox true)))
        (evaluation-environment (model-selection same-as-seed) (local-time (current now))
          (session-io-return (carrier native_v3) (delivery_id grant{i}) (caller_format (id morphz.chat)) (body_value_schema same-as-seed) (annotations_enabled false) (annotation_observation_refs)))
        (evaluate (activation (id act{i}) (principal p)) (thread (kind dialogue-turn) (turn m{i}) (id mine{i})) (root-input (observation-ref @e{i}))))");
    record
}

fn encode(
    history: &[PromptCacheStructuredDelta],
    change: (&str, &str),
) -> (bool, Vec<ModelTextPart>) {
    let start = format!(
        "(context (kernel (active-session a)) {})",
        directory(0, false)
    );
    let seed = segmented_text_message(
        "user",
        SegmentedModelText {
            mind_prefix: false,
            prompt_cache_key: Some("scope".into()),
            parts: vec![ModelTextPart {
                text: start.clone(),
                cache_boundary_after: true,
                cache_boundary_candidate_after: false,
            }],
        },
    )
    .unwrap();
    let mut patch = history.last().unwrap().clone();
    let view = crate::sexpr::parse(&patch.text).unwrap();
    let peers = SessionActivity::between(&crate::sexpr::parse(&start).unwrap(), &view);
    patch.text = patch
        .text
        .replace("(current-activation ", "(patch-current-activation ")
        .replace("(evaluate ", "(patch-evaluate ")
        .replacen(change.0, change.1, 1);
    let full =
        split_state_with_activity(&seed, history, None, "scope", Some(&patch), peers.as_ref())
            .unwrap();
    let appended = append_execution_message(&full, history, SessionPosture::Work);
    (
        appended.is_some(),
        segmented_model_text(&appended.unwrap_or(full))
            .unwrap()
            .parts,
    )
}

#[test]
fn shared_input_keeps_the_complete_prefix_and_only_its_own_execution_binding() {
    let mut history = vec![observation(1, "a"), entry(1, Some(2))];
    let mut prior = Vec::new();
    for i in [1, 4, 5] {
        match i {
            4 => history.extend([
                observation(2, "b"),
                observation(3, "b"),
                observation(4, "a"),
                entry(4, Some(3)),
            ]),
            5 => history.extend([observation(5, "a"), entry(5, None)]),
            _ => {}
        }
        let (ok, parts) = encode(&history, ("absent", "absent"));
        assert!(ok, "turn {i}: {}", parts.last().unwrap().text);
        assert!(parts.starts_with(&prior));
        let text = &parts.last().unwrap().text;
        assert!(text.contains(&format!("(input-binding (thread mine{i})")));
        assert!(!text.contains("grant"));
        match i {
            1 => assert!(text.contains("(root-input preview2)")),
            4 => {
                assert!(text.contains("(root-input @e3)"));
                assert!(!text.contains("preview3"));
                assert!(parts.iter().any(|part| part.text.contains("proof3")));
            }
            _ => assert!(text.contains("(concurrent-activations)")),
        }
        prior = parts;
    }
}

#[test]
fn shared_input_falls_back_for_changed_authority_or_unaccounted_activity() {
    let mut history = vec![observation(1, "a"), entry(1, Some(2))];
    for change in [
        ("id other", "id mine1"),
        ("delivery none", "delivery pending"),
        ("in-flight-activations 2", "in-flight-activations 1"),
        ("preview2", "different"),
        ("(queue)", "(queue (scheduled (thread other)))"),
        ("(kernel ", "(kernel (context-pressure (level warning)) "),
    ] {
        let (ok, parts) = encode(&history, change);
        assert!(!ok, "{change:?}");
        let tail = &parts.last().unwrap().text;
        assert!(tail.contains("set-active-evaluation") && tail.contains("concurrent-activations"));
    }
    for change in [
        ("projection full", "projection metadata"),
        ("principals p", "principals other"),
        ("session b", "session a"),
        ("delivery none", "delivery pending"),
        ("status running", "status running) (pending-tools read"),
    ] {
        let mut altered = history.clone();
        altered[1].text = altered[1].text.replace(change.0, change.1);
        assert!(!encode(&altered, ("absent", "absent")).0, "{change:?}");
    }
    // If a future peer root never becomes visible or was retired, never
    // resurrect its preview from the historical evaluation.
    history.extend([observation(3, "a"), entry(3, None)]);
    let (_, parts) = encode(&history, ("absent", "absent"));
    assert!(!parts.iter().any(|part| part.text.contains("preview2")));
}

#[test]
fn queued_and_open_idle_dialogue_are_read_only_not_a_pending_delivery() {
    let mut history = vec![observation(1, "a"), entry(1, Some(2))];
    let before = history[1].text.clone();
    history[1].text = before
        .replacen("(phase running)", "(phase runnable)", 1)
        .replace("(status running)", "(status queued)");
    let (ok, parts) = encode(&history, ("absent", "absent"));
    assert!(ok && parts.last().unwrap().text.contains("(status queued)"));
    history[1].text = before.replace("(status running)", "(status queued)");
    assert!(!encode(&history, ("absent", "absent")).0);
    history[1].text=before.replacen("(phase running)","(phase idle)",1).replace(
        "(activation (id peer) (session b) (root-turn @e2) (thread-kind dialogue_turn) (thread-id b) (status running) (root-input preview2))","").replace("(active-activations peer)","");
    let (ok, parts) = encode(&history, ("absent", "absent"));
    assert!(ok && parts.last().unwrap().text.contains("(phase idle)"));
}
