//! Only the trusted manifest supplies this recipe. It is nested in definition
//! so older ToolDefinition readers ignore it and see the full tool. Neither
//! the recipe nor the transport ever becomes part of provider parameters.
use super::*;
use crate::llm::ProjectionModel;

#[derive(Clone, Deserialize)]
#[serde(try_from = "WireDefinition")]
pub(super) struct HostDefinition {
    pub full: ToolDefinition,
    projected: Option<Projection>,
}

#[derive(Clone)]
struct Projection {
    models: Option<Vec<ProjectionModel>>,
    view: ToolDefinition,
}

impl HostDefinition {
    pub(super) fn for_models(&self, candidates: &[ProjectionModel]) -> Option<&ToolDefinition> {
        let projection = self.projected.as_ref()?;
        if let Some(allowed) = &projection.models {
            if candidates.is_empty() || candidates.iter().any(|m| !allowed.contains(m)) {
                return None;
            }
        }
        Some(&projection.view)
    }
}

impl std::ops::Deref for HostDefinition {
    type Target = ToolDefinition;
    fn deref(&self) -> &Self::Target {
        &self.full
    }
}

impl From<ToolDefinition> for HostDefinition {
    fn from(full: ToolDefinition) -> Self {
        Self {
            full,
            projected: None,
        }
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct WireDefinition {
    name: String,
    description: String,
    parameters: Value,
    model_projection: Option<Recipe>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Recipe {
    version: u32,
    // An omitted list applies to every route. Never widen a malformed explicit scope.
    #[serde(default, deserialize_with = "specified_models")]
    models: Option<Vec<ProjectionModel>>,
    omit_properties: Vec<String>,
    exclude_enum_values: BTreeMap<String, Vec<String>>,
    discovery: Discovery,
    // Optional instruction and parameter summaries belong only to the model
    // view. Full definitions remain the source of truth for jobs and Yao.
    compact: Option<CompactView>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CompactView {
    description: String,
    objects: BTreeMap<String, String>,
}

fn specified_models<'de, D: serde::Deserializer<'de>>(
    input: D,
) -> Result<Option<Vec<ProjectionModel>>, D::Error> {
    let models = Vec::<ProjectionModel>::deserialize(input)?;
    if models.is_empty() || models.iter().any(|m| m.model.trim().is_empty()) {
        return Err(serde::de::Error::custom("invalid model projection scope"));
    }
    Ok(Some(models))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Discovery {
    property: String,
    domains: Vec<String>,
}

impl TryFrom<WireDefinition> for HostDefinition {
    type Error = &'static str;
    fn try_from(wire: WireDefinition) -> Result<Self, Self::Error> {
        let full = ToolDefinition {
            name: wire.name,
            description: wire.description,
            parameters: wire.parameters,
        };
        let projected = wire
            .model_projection
            .map(|r| r.compile(&full))
            .transpose()?;
        Ok(Self { full, projected })
    }
}

impl Recipe {
    fn compile(self, full: &ToolDefinition) -> Result<Projection, &'static str> {
        // v1 supports object discriminators with independent optional fields.
        // Fail registration on an incompatible recipe instead of silently
        // losing an action or weakening root validation.
        let mut view = full.clone();
        let root = &mut view.parameters;
        if self.version != 1
            || self.omit_properties.is_empty()
            || self.omit_properties.len() != self.discovery.domains.len()
            || self.discovery.domains.iter().any(|s| s.is_empty())
            || self.discovery.domains.iter().collect::<HashSet<_>>().len()
                != self.discovery.domains.len()
            || self.exclude_enum_values.len() != 1
            || root["type"] != "object"
            || root["additionalProperties"] != false
            || root.as_object().is_none_or(|o| {
                o.keys().any(|k| {
                    !matches!(
                        k.as_str(),
                        "type"
                            | "properties"
                            | "required"
                            | "additionalProperties"
                            | "$defs"
                            | "$schema"
                            | "description"
                            | "title"
                    )
                })
            })
        {
            return Err("unsupported discovery schema");
        }
        let required = root["required"]
            .as_array()
            .cloned()
            .ok_or("missing required discriminator")?;
        let (selector, hidden) = self.exclude_enum_values.into_iter().next().unwrap();
        if !required.iter().any(|k| k == &selector)
            || hidden.len() != self.omit_properties.len()
            || required
                .iter()
                .any(|k| self.omit_properties.iter().any(|p| k == p))
        {
            return Err("invalid projection of required property");
        }
        let properties = root["properties"]
            .as_object_mut()
            .ok_or("missing properties")?;
        for field in self.omit_properties {
            properties
                .remove(&field)
                .ok_or("unknown or duplicate omitted property")?;
        }
        let discovery = self.discovery.property;
        let variants = properties
            .get(&discovery)
            .and_then(|p| p.get("oneOf"))
            .and_then(Value::as_array)
            .ok_or("missing discovery carrier")?;
        for action in ["list", "describe", "invoke"] {
            if !variants.iter().any(|v| {
                v["properties"]["action"]["const"] == action
                    && (action == "list" || v["properties"]["operationId"]["type"] == "string")
                    && (action != "invoke" || v["properties"].get("parameters").is_some())
            }) {
                return Err("missing discovery operation");
            }
        }
        if let Some(compact) = self.compact {
            // These are still directly callable inputs. The same tool must
            // offer a typed read-only query for every deferred input shape.
            let details = variants
                .iter()
                .find(|v| v["properties"]["action"]["const"] == "schema")
                .ok_or("missing parameter discovery")?;
            let names = details["properties"]["field"]["enum"]
                .as_array()
                .ok_or("missing parameter discovery fields")?;
            if compact.description.trim().is_empty()
                || compact.objects.is_empty()
                || names.len() != compact.objects.len()
                || !details["required"].as_array().is_some_and(|fields| {
                    ["action", "field"]
                        .iter()
                        .all(|k| fields.iter().any(|v| v == *k))
                })
                || compact
                    .objects
                    .keys()
                    .any(|name| !names.iter().any(|n| n == name))
            {
                return Err("incomplete parameter discovery");
            }
            for (field, hint) in compact.objects {
                if field == discovery
                    || field == selector
                    || hint.trim().is_empty()
                    || required.iter().any(|k| k == &field)
                {
                    return Err("cannot defer required or routing fields");
                }
                let shape = properties
                    .get_mut(&field)
                    .ok_or("unknown deferred property")?;
                let array = shape["type"] == "array";
                let item = if array { &shape["items"] } else { &*shape };
                if item["type"] != "object"
                    && !item["oneOf"].as_array().is_some_and(|branches| {
                        !branches.is_empty() && branches.iter().all(|b| b["type"] == "object")
                    })
                {
                    return Err("deferred input must contain objects");
                }
                let object = json!({"type":"object","additionalProperties":true});
                if array {
                    // Only the item shape is deferred. Keep collection bounds on the wire.
                    shape["items"] = object;
                } else {
                    *shape = object;
                }
                shape["description"] = Value::String(hint);
            }
            view.description = compact.description;
        }
        let actions = properties
            .get_mut(&selector)
            .and_then(|p| p.get_mut("enum"))
            .and_then(Value::as_array_mut)
            .ok_or("missing action enum")?;
        for value in hidden {
            let index = actions
                .iter()
                .position(|v| v == &value)
                .ok_or("unknown or duplicate hidden action")?;
            actions.remove(index);
        }
        if !actions.iter().any(|v| v == &discovery) {
            return Err("missing discovery action");
        }
        prune_definitions(root)?;
        Ok(Projection {
            models: self.models,
            view,
        })
    }
}

// Zod emits local, potentially shared definitions. Follow only reachable
// references and visit each once (including recursive schemas).
fn prune_definitions(root: &mut Value) -> Result<(), &'static str> {
    fn visit(
        node: &Value,
        definitions: &Value,
        seen: &mut HashSet<String>,
    ) -> Result<(), &'static str> {
        match node {
            Value::Object(object) => {
                if let Some(reference) = object.get("$ref") {
                    let key = reference
                        .as_str()
                        .and_then(|r| r.strip_prefix("#/$defs/"))
                        .ok_or("unsupported discovery reference")?;
                    if seen.insert(key.to_owned()) {
                        visit(
                            definitions.get(key).ok_or("dangling schema reference")?,
                            definitions,
                            seen,
                        )?;
                    }
                }
                for child in object.values() {
                    visit(child, definitions, seen)?;
                }
            }
            Value::Array(array) => {
                for child in array {
                    visit(child, definitions, seen)?;
                }
            }
            _ => {}
        }
        Ok(())
    }
    let mut seen = HashSet::new();
    let mut definitions = root
        .as_object_mut()
        .unwrap()
        .remove("$defs")
        .unwrap_or(Value::Null);
    visit(root, &definitions, &mut seen)?;
    if let Some(map) = definitions.as_object_mut() {
        map.retain(|key, _| seen.contains(key));
        if !map.is_empty() {
            root["$defs"] = definitions;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    fn manifest() -> Value {
        json!({
            "name":"host_test","description":"operations",
            "parameters":{"type":"object","additionalProperties":false,"required":["action"],
                "$defs":{"leaf":{"type":"string"},"unused":{"type":"integer"}},
                "properties":{
                    "action":{"type":"string","enum":["operations","reader","keep"]},
                    "keep":{"$ref":"#/$defs/leaf"},
                    "reader":{"$ref":"#/$defs/unused"},
                    "operations":{"oneOf":[
                        {"properties":{"action":{"const":"list"}}},
                        {"properties":{"action":{"const":"describe"},"operationId":{"type":"string"}}},
                        {"properties":{"action":{"const":"invoke"},"operationId":{"type":"string"},"parameters":{}}}
                    ]}
                }},
            "model_projection":{"version":1,"omit_properties":["reader"],
               "models":[{"protocol":"openai-responses","model":"tested"}],
               "exclude_enum_values":{"action":["reader"]},
               "discovery":{"property":"operations","domains":["reader"]}}
        })
    }

    #[test]
    fn discovery_is_presentation_only_and_prior_readers_remain_full() {
        let data = manifest();
        let plain: ToolDefinition = serde_json::from_value(data.clone()).unwrap();
        let registration: HostDefinition = serde_json::from_value(data).unwrap();
        assert_eq!(registration.full.parameters, plain.parameters);
        let tested = ProjectionModel {
            protocol: crate::config::ModelProtocol::OpenaiResponses,
            model: "tested".into(),
        };
        let other = ProjectionModel {
            model: "unverified".into(),
            ..tested.clone()
        };
        assert!(registration.for_models(&[]).is_none());
        assert!(registration.for_models(&[tested.clone(), other]).is_none());
        assert!(registration
            .for_models(&[ProjectionModel {
                protocol: crate::config::ModelProtocol::OpenaiChat,
                ..tested.clone()
            }])
            .is_none());
        let view = registration.for_models(&[tested]).unwrap().clone();
        assert!(view.parameters["properties"].get("reader").is_none());
        assert_eq!(
            view.parameters["properties"]["action"]["enum"],
            json!(["operations", "keep"])
        );
        assert_eq!(view.parameters["$defs"], json!({"leaf":{"type":"string"}}));
        assert_eq!(view.parameters["additionalProperties"], false);
        let model = crate::session_io::native::model_tools(&[view]).unwrap();
        assert!(model[0].parameters["properties"].get("_morphz").is_some());
        assert!(registration.full.parameters["properties"]
            .get("_morphz")
            .is_none());
    }

    #[test]
    fn omitted_scope_projects_for_all_protocols_mixed_and_unresolved_routes() {
        use crate::config::ModelProtocol::*;
        let mut data = manifest();
        data["model_projection"]
            .as_object_mut()
            .unwrap()
            .remove("models");
        let host: HostDefinition = serde_json::from_value(data.clone()).unwrap();
        let expected = host.for_models(&[]).unwrap();
        assert!(expected.parameters["properties"].get("reader").is_none());
        let routes = [
            OpenaiResponses,
            OpenaiChat,
            GeminiContent,
            AnthropicMessages,
        ]
        .map(|protocol| ProjectionModel {
            protocol,
            model: "arbitrary".into(),
        });
        for route in &routes {
            assert_eq!(
                host.for_models(std::slice::from_ref(route))
                    .unwrap()
                    .parameters,
                expected.parameters
            );
        }
        assert_eq!(
            host.for_models(&routes).unwrap().parameters,
            expected.parameters
        );
        data.as_object_mut().unwrap().remove("model_projection");
        let full: HostDefinition = serde_json::from_value(data).unwrap();
        assert!(full.for_models(&routes).is_none());
    }

    #[test]
    fn discovery_rejects_contract_changes_or_missing_paths() {
        for (pointer, value) in [
            ("/model_projection/version", json!(2)),
            ("/model_projection/models", Value::Null),
            ("/model_projection/models", json!([])),
            ("/model_projection/models/0/model", json!(" ")),
            ("/parameters/required", json!(["action", "reader"])),
            ("/model_projection/omit_properties", json!(["absent"])),
            (
                "/model_projection/exclude_enum_values/action",
                json!(["operations"]),
            ),
            ("/parameters/properties/keep/$ref", json!("#/$defs/missing")),
            ("/parameters/properties/operations/oneOf", json!([])),
        ] {
            let mut data = manifest();
            *data.pointer_mut(pointer).unwrap() = value;
            assert!(
                serde_json::from_value::<HostDefinition>(data).is_err(),
                "{pointer}"
            );
        }
    }
    fn with_compact_help() -> Value {
        let mut data = manifest();
        let root = &mut data["parameters"]["properties"];
        root["keep"] = json!({"type":"object","properties":{"secretary":{"type":"string"}}});
        root["operations"]["oneOf"]
            .as_array_mut()
            .unwrap()
            .push(json!({
                "type":"object","required":["action","field"],"additionalProperties":false,
                "properties":{"action":{"const":"schema"},"field":{"type":"string","enum":["keep"]}}
            }));
        data["model_projection"]["compact"] =
            json!({"description":"concise","objects":{"keep":"see schema"}});
        data
    }

    #[test]
    fn compact_object_arrays_keep_bounds_and_dispatch_schema() {
        let mut data = with_compact_help();
        let shape = json!({"type":"array","minItems":1,"maxItems":100,
            "items":{"oneOf":[{"type":"object","required":["type"]},{"type":"object"}]}});
        data["parameters"]["properties"]["keep"] = shape.clone();
        let host: HostDefinition = serde_json::from_value(data).unwrap();
        let view = &host.projected.as_ref().unwrap().view.parameters["properties"]["keep"];
        assert_eq!(
            view,
            &json!({"type":"array","minItems":1,"maxItems":100,
            "items":{"type":"object","additionalProperties":true},"description":"see schema"})
        );
        assert_eq!(host.full.parameters["properties"]["keep"], shape);
    }

    #[test]
    fn compact_objects_preserve_direct_actions_without_weakening_the_executed_definition() {
        let data = with_compact_help();
        let orig: ToolDefinition = serde_json::from_value(data.clone()).unwrap();
        let host: HostDefinition = serde_json::from_value(data).unwrap();
        let model = host
            .for_models(&[ProjectionModel {
                protocol: crate::config::ModelProtocol::OpenaiResponses,
                model: "tested".into(),
            }])
            .unwrap();
        assert_eq!(model.description, "concise");
        assert_eq!(
            model.parameters["properties"]["keep"]["description"],
            "see schema"
        );
        assert_eq!(
            model.parameters["properties"]["action"]["enum"],
            json!(["operations", "keep"])
        );
        assert_eq!(
            model.parameters["properties"]["operations"],
            orig.parameters["properties"]["operations"]
        );
        assert_eq!(host.full.parameters, orig.parameters);
        assert_eq!(host.full.description, orig.description);
        assert!(model.parameters["properties"]["keep"]
            .get("properties")
            .is_none());
        assert_eq!(model.parameters["additionalProperties"], false);
    }

    #[test]
    fn compact_discovery_must_be_total_and_cannot_hide_required_fields() {
        for (path, value) in [
            ("/model_projection/compact/description", json!("  ")),
            ("/model_projection/compact/objects", json!({})),
            ("/model_projection/compact/objects/keep", json!("")),
            ("/parameters/required", json!(["action", "keep"])),
            ("/parameters/properties/keep", json!({"type":"array"})),
            (
                "/parameters/properties/keep",
                json!({"type":"array","items":{"type":"string"}}),
            ),
            (
                "/parameters/properties/operations/oneOf/3/properties/field/enum",
                json!(["wrong"]),
            ),
            (
                "/parameters/properties/operations/oneOf/3/required",
                json!(["action"]),
            ),
            (
                "/parameters/properties/operations/oneOf/3/properties/action/const",
                json!("execute"),
            ),
        ] {
            let mut data = with_compact_help();
            *data.pointer_mut(path).unwrap() = value;
            assert!(
                serde_json::from_value::<HostDefinition>(data).is_err(),
                "{path}"
            );
        }
    }
}
