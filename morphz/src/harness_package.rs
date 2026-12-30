//! Loader for `.hns` Harness packages.
//!
//! A Harness may be distributed as one compact file or as a directory with
//! separate Yao artifacts.  Both forms normalize into [`HarnessPackage`];
//! downstream attachment and execution must not branch on the physical form.

use std::collections::BTreeMap;
use std::fmt;
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;

use crate::event::Event;
use crate::harness::{
    DomainHarness, HarnessBinding, HarnessBindingScope, HarnessDescriptor, HarnessError,
    HarnessRegistry,
};
use crate::memory::{EventStore, QueryFilter, RuntimeStore};
use crate::sexpr::SExpr;
use crate::sexpr_eval::{inspect_program_source, EvaluationOwner};
use serde_json::json;
use sha2::{Digest, Sha256};

pub const HARNESS_PACKAGE_TOPIC: &str = "runtime/harness_package_registered";
pub const HARNESS_BINDING_TOPIC: &str = "runtime/harness_binding";
pub const EVALUATION_HARNESS_BINDING_TOPIC: &str = "runtime/evaluation_harness_binding";
/// Bounded source transport for operator-driven live installation. No remote
/// filesystem path or executable admission is implied by installing a package.
pub const MAX_HARNESS_INSTALL_SOURCE_BYTES: usize = 1024 * 1024;

#[derive(Debug)]
pub struct HarnessPackageError {
    message: String,
}

impl HarnessPackageError {
    fn new(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
        }
    }
}

impl fmt::Display for HarnessPackageError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(&self.message)
    }
}

impl std::error::Error for HarnessPackageError {}

impl From<std::io::Error> for HarnessPackageError {
    fn from(error: std::io::Error) -> Self {
        Self::new(error.to_string())
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HarnessManifest {
    pub id: String,
    pub version: String,
    pub title: String,
    pub entry: Option<String>,
    /// Opaque package metadata participates in immutable artifact identity,
    /// never in evaluation or delivery policy. Retained historical packages
    /// must not change hash merely because an obsolete field has no consumer.
    pub metadata: Vec<SExpr>,
    /// Explicit Work binding, distinct from a Yao program's static tool ceiling.
    pub native_work: bool,
    pub tools: Vec<String>,
    pub skills: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HarnessProgram {
    /// Logical ID after both package forms have been normalized.
    pub id: String,
    pub owner: EvaluationOwner,
    pub declared_tools: Option<Vec<String>>,
    /// Canonical `(types ...)` declaration shared with this package's `fn`
    /// module and model-authored calls to exported functions.
    pub type_source: Option<String>,
    /// Canonical Yao source. The full validator lowers this into Typed Plan IR
    /// when an Objective/Evaluation activates the Harness.
    pub source: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HarnessFunction {
    pub name: String,
    pub visibility: crate::yao::FunctionVisibility,
    /// Canonical complete `(fn ...)` source used for admission and hashing.
    pub source: String,
    /// Canonical declaration with `(body ...)` removed. Only exported
    /// interfaces enter model-visible Context.
    pub interface_source: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HarnessPackageOrigin {
    File(PathBuf),
    Directory(PathBuf),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HarnessPackage {
    pub manifest: HarnessManifest,
    pub contract: SExpr,
    pub mind: Option<SExpr>,
    pub functions: Vec<HarnessFunction>,
    pub entry: HarnessProgram,
    /// Hash of the normalized logical package, independent from whether it was
    /// loaded from one `.hns` file or a directory.
    pub artifact_hash: String,
    pub origin: HarnessPackageOrigin,
}

impl HarnessPackage {
    pub fn load(path: impl AsRef<Path>) -> Result<Self, HarnessPackageError> {
        let path = path.as_ref();
        require_hns_suffix(path)?;
        if path.is_file() {
            Self::load_file(path)
        } else if path.is_dir() {
            Self::load_directory(path)
        } else {
            Err(HarnessPackageError::new(format!(
                "Harness package does not exist or is not a file/directory: {}",
                path.display()
            )))
        }
    }

    pub fn from_source(
        source_name: impl Into<PathBuf>,
        source: &str,
    ) -> Result<Self, HarnessPackageError> {
        let source_name = source_name.into();
        require_hns_suffix(&source_name)?;
        let typed_forms = crate::yao::parse_all(source, crate::yao::ParseLimits::default())
            .map_err(|error| {
                HarnessPackageError::new(format!(
                    "{} is not valid typed Yao: {error}",
                    source_name.display()
                ))
            })?;
        // HNS source uses the Yao lexer (including line comments). The legacy
        // metadata tree is only a projection of those already-parsed forms;
        // parsing the raw source twice made valid commented packages disagree.
        let forms = typed_forms
            .iter()
            .map(|form| {
                crate::sexpr::parse(&crate::yao::canonical_source(form))
                    .map_err(|error| HarnessPackageError::new(error.to_string()))
            })
            .collect::<Result<Vec<_>, _>>()?;

        let mut manifest = None;
        let mut contract = None;
        let mut mind = None;
        let mut functions = BTreeMap::new();
        let mut program_source = None;

        for (form, typed_form) in forms.into_iter().zip(typed_forms) {
            match root_name(&form)? {
                "manifest" => set_once(&mut manifest, form, "manifest")?,
                "contract" => set_once(&mut contract, form, "contract")?,
                "mind" => set_once(&mut mind, form, "mind")?,
                "fn" => {
                    let function = parse_harness_function(&typed_form)?;
                    if functions.insert(function.name.clone(), function).is_some() {
                        return Err(HarnessPackageError::new(
                            "single-file .hns declares the same fn name more than once",
                        ));
                    }
                }
                "eval" | "infer" => {
                    if program_source
                        .replace(crate::yao::canonical_source(&typed_form))
                        .is_some()
                    {
                        return Err(HarnessPackageError::new(
                            "single-file .hns may contain only one (eval/infer ...)".to_string(),
                        ));
                    }
                }
                other => {
                    return Err(HarnessPackageError::new(format!(
                        "single-file .hns contains unknown top-level artifact '({other} ...)'; v1 accepts only manifest, contract, mind, fn, and eval/infer"
                    )))
                }
            }
        }

        let manifest = parse_manifest(&manifest.ok_or_else(|| {
            HarnessPackageError::new("single-file .hns is missing (manifest ...)")
        })?)?;
        let contract = contract.ok_or_else(|| {
            HarnessPackageError::new("single-file .hns is missing (contract ...)")
        })?;
        let program_source = program_source.ok_or_else(|| {
            HarnessPackageError::new("single-file .hns is missing (eval ...) or (infer ...)")
        })?;
        let header = inspect_program_source(&program_source)
            .map_err(|error| HarnessPackageError::new(error.to_string()))?;
        let type_source = program_type_source(&program_source, manifest.native_work)?;
        validate_model_entry_declaration(header.owner, header.declared_tools.as_deref())?;
        validate_program_capabilities(&manifest, header.declared_tools.as_deref())?;
        validate_function_module_declaration(functions.len(), header.declared_tools.as_deref())?;
        let program_id = manifest.entry.clone().unwrap_or_else(|| "main".to_string());

        Ok(Self::from_normalized_parts(
            manifest,
            contract,
            mind,
            functions.into_values().collect(),
            HarnessProgram {
                id: program_id,
                owner: header.owner,
                declared_tools: header.declared_tools,
                type_source,
                source: program_source,
            },
            HarnessPackageOrigin::File(source_name),
        ))
    }

    fn load_file(path: &Path) -> Result<Self, HarnessPackageError> {
        let source = fs::read_to_string(path).map_err(|error| {
            HarnessPackageError::new(format!("failed to read {}: {error}", path.display()))
        })?;
        Self::from_source(path.to_path_buf(), &source)
    }

    fn load_directory(path: &Path) -> Result<Self, HarnessPackageError> {
        let manifest_form = read_one_artifact(&path.join("manifest.yao"), "manifest")?;
        let manifest = parse_manifest(&manifest_form)?;
        let entry = manifest.entry.as_deref().ok_or_else(|| {
            HarnessPackageError::new(
                "directory .hns manifest must declare (entry \"relative-path\")",
            )
        })?;
        let entry_path = resolve_package_path(path, entry)?;
        let program_source = read_program_artifact(&entry_path)?;
        let header = inspect_program_source(&program_source)
            .map_err(|error| HarnessPackageError::new(error.to_string()))?;
        let type_source = program_type_source(&program_source, manifest.native_work)?;
        validate_model_entry_declaration(header.owner, header.declared_tools.as_deref())?;
        validate_program_capabilities(&manifest, header.declared_tools.as_deref())?;

        let contract = read_one_artifact(&path.join("contract.yao"), "contract")?;
        let mind_path = path.join("mind.yao");
        let mind = if mind_path.exists() {
            Some(read_one_artifact(&mind_path, "mind")?)
        } else {
            None
        };
        let functions = read_function_artifacts(path)?;
        validate_function_module_declaration(functions.len(), header.declared_tools.as_deref())?;
        let program_id = Path::new(entry)
            .file_stem()
            .and_then(|name| name.to_str())
            .unwrap_or("main")
            .to_string();

        Ok(Self::from_normalized_parts(
            manifest,
            contract,
            mind,
            functions,
            HarnessProgram {
                id: program_id,
                owner: header.owner,
                declared_tools: header.declared_tools,
                type_source,
                source: program_source,
            },
            HarnessPackageOrigin::Directory(path.to_path_buf()),
        ))
    }

    fn from_normalized_parts(
        manifest: HarnessManifest,
        contract: SExpr,
        mind: Option<SExpr>,
        functions: Vec<HarnessFunction>,
        entry: HarnessProgram,
        origin: HarnessPackageOrigin,
    ) -> Self {
        let mut package = Self {
            manifest,
            contract,
            mind,
            functions,
            entry,
            artifact_hash: String::new(),
            origin,
        };
        package.artifact_hash = format!(
            "sha256:{:x}",
            Sha256::digest(package.canonical_source().as_bytes())
        );
        package
    }

    /// Legacy logical encoding used for package identity. Keep this stable:
    /// metadata predates the typed lexer and its historical Display spelling
    /// must not invalidate immutable installed hashes. Use loadable_source for
    /// persistence (literal control characters need Yao escaping).
    pub fn canonical_source(&self) -> String {
        self.encode_source(false)
    }

    /// Valid typed Yao transport with the same logical package identity.
    pub fn loadable_source(&self) -> String {
        self.encode_source(true)
    }

    fn encode_source(&self, loadable: bool) -> String {
        let mut manifest = vec![
            SExpr::Atom("manifest".to_string()),
            scalar_form("id", &self.manifest.id),
            scalar_form("version", &self.manifest.version),
            scalar_form("title", &self.manifest.title),
            scalar_form("entry", &self.entry.id),
        ];
        manifest.extend(self.manifest.metadata.iter().cloned());
        let mut capabilities = vec![SExpr::Atom("capabilities".to_string())];
        if !self.manifest.tools.is_empty() {
            let kind = if self.manifest.native_work {
                "work-tools"
            } else {
                "tools"
            };
            let mut tools = vec![SExpr::Atom(kind.to_string())];
            tools.extend(self.manifest.tools.iter().cloned().map(SExpr::Atom));
            capabilities.push(SExpr::List(tools));
        }
        if !self.manifest.skills.is_empty() {
            let mut skills = vec![SExpr::Atom("skills".to_string())];
            skills.extend(self.manifest.skills.iter().cloned().map(SExpr::Atom));
            capabilities.push(SExpr::List(skills));
        }
        if capabilities.len() > 1 {
            manifest.push(SExpr::List(capabilities));
        }
        let encode = |value: &SExpr| {
            if loadable {
                metadata_yao_source(value)
            } else {
                value.to_string()
            }
        };
        let mut artifacts = vec![encode(&SExpr::List(manifest)), encode(&self.contract)];
        if let Some(mind) = &self.mind {
            artifacts.push(encode(mind));
        }
        artifacts.extend(
            self.functions
                .iter()
                .map(|function| function.source.clone()),
        );
        artifacts.push(self.entry.source.clone());
        artifacts.join("\n")
    }

    pub fn descriptor(&self) -> HarnessDescriptor {
        let mut capabilities = self.manifest.tools.clone();
        capabilities.extend(self.manifest.skills.iter().cloned());
        capabilities.sort();
        capabilities.dedup();
        HarnessDescriptor {
            id: self.manifest.id.clone(),
            version: self.manifest.version.clone(),
            title: self.manifest.title.clone(),
            capabilities,
        }
    }
}

struct LoadedDomainHarness {
    package: Arc<HarnessPackage>,
}

fn metadata_yao_source(value: &SExpr) -> String {
    match value {
        SExpr::Atom(value) => {
            crate::yao::canonical_source(&crate::yao::Expr::Atom(crate::yao::syntax::Atom {
                value: value.clone(),
                kind: crate::yao::AtomKind::String,
                span: crate::yao::SourceSpan::empty(crate::yao::SourceLocation::start()),
            }))
        }
        SExpr::List(items) => format!(
            "({})",
            items
                .iter()
                .enumerate()
                .map(|(i, item)| {
                    if let (0, SExpr::Atom(name)) = (i, item) {
                        if !name.is_empty()
                            && name
                                .chars()
                                .all(|c| c.is_alphanumeric() || "_./-".contains(c))
                        {
                            return name.clone();
                        }
                    }
                    metadata_yao_source(item)
                })
                .collect::<Vec<_>>()
                .join(" ")
        ),
    }
}

impl DomainHarness for LoadedDomainHarness {
    fn descriptor(&self) -> HarnessDescriptor {
        self.package.descriptor()
    }

    fn compact_contract(&self) -> String {
        self.package.contract.to_string()
    }

    fn artifact_hash(&self) -> Option<String> {
        Some(self.package.artifact_hash.clone())
    }

    fn default_mind(&self) -> Option<String> {
        self.package.mind.as_ref().map(ToString::to_string)
    }

    fn entry_program(&self) -> Option<String> {
        Some(self.package.entry.source.clone())
    }

    fn native_work_entry(&self) -> bool {
        self.package.manifest.native_work
    }

    fn function_sources(&self) -> Vec<String> {
        self.package
            .functions
            .iter()
            .map(|function| function.source.clone())
            .collect()
    }

    fn type_sources(&self) -> Vec<String> {
        self.package.entry.type_source.iter().cloned().collect()
    }

    fn exported_function_interfaces(&self) -> Vec<String> {
        self.package
            .functions
            .iter()
            .filter(|function| function.visibility == crate::yao::FunctionVisibility::Exported)
            .map(|function| function.interface_source.clone())
            .collect()
    }
}

impl HarnessRegistry {
    /// Registers a normalized package at the existing Domain Harness boundary.
    ///
    /// This does not activate its program or grant its declared capabilities.
    pub fn register_package(
        &self,
        package: HarnessPackage,
    ) -> Result<Arc<HarnessPackage>, HarnessError> {
        let package = Arc::new(package);
        self.register(Arc::new(LoadedDomainHarness {
            package: Arc::clone(&package),
        }))?;
        Ok(package)
    }
}

/// Persist one normalized installable package in the immutable Runtime
/// catalog. The Event ID is stable for `(id, version)`, so trying to mutate an
/// installed version is rejected rather than silently creating split-brain
/// bindings.
pub async fn persist_harness_package(
    store: &dyn EventStore,
    package: &HarnessPackage,
) -> Result<bool, HarnessError> {
    let event_id = stable_catalog_event_id(
        "harness_package",
        &format!("{}\0{}", package.manifest.id, package.manifest.version),
    );
    let existing = store
        .query(QueryFilter {
            event_id: Some(event_id.clone()),
            ..Default::default()
        })
        .await?;
    if let Some(existing) = existing.first() {
        let existing_hash = existing
            .payload
            .get("artifact_hash")
            .and_then(|value| value.as_str());
        if existing_hash == Some(package.artifact_hash.as_str()) {
            return Ok(false);
        }
        return Err(format!(
            "Harness '{}@{}' is already persisted with a different artifact",
            package.manifest.id, package.manifest.version
        )
        .into());
    }

    store
        .append(Event::new(
            event_id,
            "Runtime-HarnessRegistry".to_string(),
            "harness_package".to_string(),
            HARNESS_PACKAGE_TOPIC.to_string(),
            [
                ("harness_id".to_string(), json!(package.manifest.id)),
                (
                    "harness_version".to_string(),
                    json!(package.manifest.version),
                ),
                ("artifact_hash".to_string(), json!(package.artifact_hash)),
                (
                    "canonical_source".to_string(),
                    json!(package.loadable_source()),
                ),
            ]
            .into_iter()
            .collect(),
        ))
        .await?;
    Ok(true)
}

pub async fn load_persisted_harness_packages(
    store: &dyn EventStore,
) -> Result<Vec<HarnessPackage>, HarnessError> {
    let events = store
        .query(QueryFilter {
            topic: Some(HARNESS_PACKAGE_TOPIC.to_string()),
            ..Default::default()
        })
        .await?;
    let mut packages = Vec::with_capacity(events.len());
    for event in events {
        let id = required_event_string(&event, "harness_id")?;
        let version = required_event_string(&event, "harness_version")?;
        let expected_hash = required_event_string(&event, "artifact_hash")?;
        let source = required_event_string(&event, "canonical_source")?;
        let package = HarnessPackage::from_source(format!("{id}.hns"), source)?;
        if package.manifest.version != version || package.artifact_hash != expected_hash {
            return Err(format!(
                "persisted Harness '{}@{}' canonical source does not match its catalog identity",
                id, version
            )
            .into());
        }
        packages.push(package);
    }
    packages.sort_by(|left, right| {
        left.manifest
            .id
            .cmp(&right.manifest.id)
            .then_with(|| left.manifest.version.cmp(&right.manifest.version))
    });
    Ok(packages)
}

/// Unload obsolete executables without deleting immutable source/history.
/// A failed store read or concurrent admission leaves the registry intact.
pub async fn collect_unused_harnesses(
    store: &dyn RuntimeStore,
    registry: &HarnessRegistry,
) -> Result<Vec<HarnessDescriptor>, HarnessError> {
    if registry.retained_descriptors().is_empty() {
        return Ok(Vec::new());
    }
    let snapshot = registry.collection_snapshot();
    let required = store.required_harnesses().await?;
    if required
        .iter()
        .any(|h| h.id.trim().is_empty() || h.version.trim().is_empty())
    {
        return Err("Unfinished work has an invalid Harness identity; collection deferred".into());
    }
    Ok(registry.collect_unused(snapshot, &required))
}

/// Recover an already-bound exact package from its immutable archive. This
/// is not new-work selection and never substitutes a different release.
pub async fn recover_bound_harness(
    store: &dyn EventStore,
    registry: &HarnessRegistry,
    id: &str,
    version: &str,
) -> Result<Arc<dyn DomainHarness>, HarnessError> {
    if let Some(harness) = registry.get(id, version) {
        return Ok(harness);
    }
    let events = store
        .query(QueryFilter {
            event_id: Some(stable_catalog_event_id(
                "harness_package",
                &format!("{id}\0{version}"),
            )),
            ..Default::default()
        })
        .await?;
    let event = events
        .first()
        .ok_or_else(|| format!("Bound Harness '{id}@{version}' has no source archive"))?;
    let package = HarnessPackage::from_source(
        "persisted.hns",
        required_event_string(event, "canonical_source")?,
    )?;
    if package.manifest.id != id
        || package.manifest.version != version
        || package.artifact_hash != required_event_string(event, "artifact_hash")?
    {
        return Err(
            format!("Bound Harness '{id}@{version}' archive identity is inconsistent").into(),
        );
    }
    registry.register_package(package)?;
    registry
        .get(id, version)
        .ok_or_else(|| format!("Bound Harness '{id}@{version}' could not be recovered").into())
}

/// Establishes the v1 Primary Harness binding. It is immutable for the
/// Objective lifetime: every later Evaluation inherits the same exact package
/// identity and hash.
pub fn objective_harness_binding_event(
    context_id: &str,
    objective_id: &str,
    harness: &dyn DomainHarness,
) -> Result<(HarnessBinding, Event), HarnessError> {
    let descriptor = harness.descriptor();
    let artifact_hash = harness.artifact_hash().ok_or_else(|| {
        format!(
            "Harness '{}@{}' has no artifact hash and cannot create a durable Objective binding",
            descriptor.id, descriptor.version
        )
    })?;
    let binding = HarnessBinding {
        harness_id: descriptor.id,
        harness_version: descriptor.version,
        artifact_hash,
        scope: HarnessBindingScope::ObjectiveDefault,
        objective_id: Some(objective_id.to_string()),
        evaluation_id: None,
        inherited_from_objective_id: None,
    };
    let event = Event::new(
        stable_catalog_event_id("harness_binding", objective_id),
        "Runtime-HarnessRegistry".to_string(),
        "harness_binding".to_string(),
        HARNESS_BINDING_TOPIC.to_string(),
        [
            ("context_id".to_string(), json!(context_id)),
            ("objective_id".to_string(), json!(objective_id)),
            ("harness_id".to_string(), json!(binding.harness_id)),
            (
                "harness_version".to_string(),
                json!(binding.harness_version),
            ),
            ("artifact_hash".to_string(), json!(binding.artifact_hash)),
            ("scope".to_string(), json!("objective")),
        ]
        .into_iter()
        .collect(),
    );
    Ok((binding, event))
}

pub async fn persist_objective_harness_binding(
    store: &dyn EventStore,
    context_id: &str,
    objective_id: &str,
    harness: &dyn DomainHarness,
) -> Result<HarnessBinding, HarnessError> {
    let (binding, event) = objective_harness_binding_event(context_id, objective_id, harness)?;
    let existing = store
        .query(QueryFilter {
            event_id: Some(event.id.clone()),
            ..Default::default()
        })
        .await?;
    if let Some(event) = existing.first() {
        let current = binding_from_event(event)?;
        if current == binding {
            return Ok(current);
        }
        return Err(format!(
            "Objective '{}' is already bound to '{}@{}' and cannot be rebound to '{}@{}'",
            objective_id,
            current.harness_id,
            current.harness_version,
            binding.harness_id,
            binding.harness_version
        )
        .into());
    }
    store.append(event).await?;
    Ok(binding)
}

pub async fn load_objective_harness_binding(
    store: &dyn EventStore,
    context_id: &str,
    objective_id: &str,
) -> Result<Option<HarnessBinding>, HarnessError> {
    let events = store
        .query(QueryFilter {
            context_id: Some(context_id.to_string()),
            topic: Some(HARNESS_BINDING_TOPIC.to_string()),
            objective_id: Some(objective_id.to_string()),
            latest_k: Some(1),
            ..Default::default()
        })
        .await?;
    events.first().map(binding_from_event).transpose()
}

/// Persists the exact package identity used by one concrete Runtime
/// Evaluation. The binding is immutable: retries and successor Activations
/// may repeat the same request, but cannot silently replace it.
pub async fn persist_evaluation_harness_binding(
    store: &dyn EventStore,
    context_id: &str,
    evaluation_id: &str,
    objective_id: Option<&str>,
    inherited_from_objective_id: Option<&str>,
    harness: &dyn DomainHarness,
) -> Result<HarnessBinding, HarnessError> {
    let descriptor = harness.descriptor();
    let artifact_hash = harness.artifact_hash().ok_or_else(|| {
        format!(
            "Harness '{}@{}' has no artifact hash and cannot create a durable Evaluation binding",
            descriptor.id, descriptor.version
        )
    })?;
    let binding = HarnessBinding {
        harness_id: descriptor.id,
        harness_version: descriptor.version,
        artifact_hash,
        scope: HarnessBindingScope::Evaluation,
        objective_id: objective_id.map(str::to_string),
        evaluation_id: Some(evaluation_id.to_string()),
        inherited_from_objective_id: inherited_from_objective_id.map(str::to_string),
    };
    let mut payload = serde_json::Map::from_iter([
        ("context_id".to_string(), json!(context_id)),
        ("evaluation_id".to_string(), json!(evaluation_id)),
        ("harness_id".to_string(), json!(binding.harness_id)),
        (
            "harness_version".to_string(),
            json!(binding.harness_version),
        ),
        ("artifact_hash".to_string(), json!(binding.artifact_hash)),
        ("scope".to_string(), json!("evaluation")),
    ]);
    if let Some(objective_id) = objective_id {
        payload.insert("objective_id".to_string(), json!(objective_id));
    }
    if let Some(inherited) = inherited_from_objective_id {
        payload.insert("inherited_from_objective_id".to_string(), json!(inherited));
    }
    let event = Event::new(
        stable_catalog_event_id("harness_evaluation_binding", evaluation_id),
        "Runtime-HarnessRegistry".to_string(),
        "harness_binding".to_string(),
        EVALUATION_HARNESS_BINDING_TOPIC.to_string(),
        payload,
    );
    let existing = store
        .query(QueryFilter {
            event_id: Some(event.id.clone()),
            ..Default::default()
        })
        .await?;
    if let Some(event) = existing.first() {
        let current = binding_from_event(event)?;
        if current == binding {
            return Ok(current);
        }
        return Err(format!(
            "Evaluation '{}' is already bound to '{}@{}' and cannot be rebound to '{}@{}'",
            evaluation_id,
            current.harness_id,
            current.harness_version,
            binding.harness_id,
            binding.harness_version
        )
        .into());
    }
    store.append(event).await?;
    Ok(binding)
}

pub async fn load_evaluation_harness_binding(
    store: &dyn EventStore,
    evaluation_id: &str,
) -> Result<Option<HarnessBinding>, HarnessError> {
    let events = store
        .query(QueryFilter {
            event_id: Some(stable_catalog_event_id(
                "harness_evaluation_binding",
                evaluation_id,
            )),
            ..Default::default()
        })
        .await?;
    events.first().map(binding_from_event).transpose()
}

fn binding_from_event(event: &Event) -> Result<HarnessBinding, HarnessError> {
    let scope = match event
        .payload
        .get("scope")
        .and_then(|value| value.as_str())
        .unwrap_or("objective")
    {
        "objective" | "objective_default" => HarnessBindingScope::ObjectiveDefault,
        "evaluation" => HarnessBindingScope::Evaluation,
        value => return Err(format!("unknown Harness binding scope '{value}'").into()),
    };
    Ok(HarnessBinding {
        harness_id: required_event_string(event, "harness_id")?.to_string(),
        harness_version: required_event_string(event, "harness_version")?.to_string(),
        artifact_hash: required_event_string(event, "artifact_hash")?.to_string(),
        scope,
        objective_id: event
            .payload
            .get("objective_id")
            .and_then(|value| value.as_str())
            .map(str::to_string),
        evaluation_id: event
            .payload
            .get("evaluation_id")
            .and_then(|value| value.as_str())
            .map(str::to_string),
        inherited_from_objective_id: event
            .payload
            .get("inherited_from_objective_id")
            .and_then(|value| value.as_str())
            .map(str::to_string),
    })
}

fn required_event_string<'a>(event: &'a Event, key: &str) -> Result<&'a str, HarnessError> {
    event
        .payload
        .get(key)
        .and_then(|value| value.as_str())
        .ok_or_else(|| format!("Harness catalog Event '{}' is missing '{key}'", event.id).into())
}

fn stable_catalog_event_id(prefix: &str, key: &str) -> String {
    format!(
        "{prefix}_{:x}",
        Sha256::digest(format!("morphz.{prefix}.v1\0{key}").as_bytes())
    )
}

fn require_hns_suffix(path: &Path) -> Result<(), HarnessPackageError> {
    if path.extension().and_then(|extension| extension.to_str()) == Some("hns") {
        Ok(())
    } else {
        Err(HarnessPackageError::new(format!(
            "Harness package must use the .hns suffix: {}",
            path.display()
        )))
    }
}

fn scalar_form(name: &str, value: &str) -> SExpr {
    SExpr::List(vec![
        SExpr::Atom(name.to_string()),
        SExpr::Atom(value.to_string()),
    ])
}

fn root_name(form: &SExpr) -> Result<&str, HarnessPackageError> {
    let SExpr::List(items) = form else {
        return Err(HarnessPackageError::new(
            "Harness top-level artifact must be an S-expression list",
        ));
    };
    let Some(SExpr::Atom(name)) = items.first() else {
        return Err(HarnessPackageError::new(
            "Harness top-level artifact is missing its root name",
        ));
    };
    Ok(name)
}

fn set_once(
    target: &mut Option<SExpr>,
    value: SExpr,
    name: &str,
) -> Result<(), HarnessPackageError> {
    if target.replace(value).is_some() {
        return Err(HarnessPackageError::new(format!(
            "single-file .hns may contain only one ({name} ...)"
        )));
    }
    Ok(())
}

fn read_one_artifact(path: &Path, expected: &str) -> Result<SExpr, HarnessPackageError> {
    let source = fs::read_to_string(path).map_err(|error| {
        HarnessPackageError::new(format!("failed to read {}: {error}", path.display()))
    })?;
    let typed_forms =
        crate::yao::parse_all(&source, crate::yao::ParseLimits::default()).map_err(|error| {
            HarnessPackageError::new(format!("{} is not valid Yao: {error}", path.display()))
        })?;
    let forms = typed_forms
        .iter()
        .map(|form| crate::sexpr::parse(&crate::yao::canonical_source(form)))
        .collect::<Result<Vec<_>, _>>()
        .map_err(|error| HarnessPackageError::new(error.to_string()))?;
    let [form] = forms.as_slice() else {
        return Err(HarnessPackageError::new(format!(
            "{} must contain exactly one ({expected} ...) artifact",
            path.display()
        )));
    };
    let actual = root_name(form)?;
    if actual != expected {
        return Err(HarnessPackageError::new(format!(
            "{} must have a ({expected} ...) root; found ({actual} ...)",
            path.display()
        )));
    }
    Ok(form.clone())
}

fn read_program_artifact(path: &Path) -> Result<String, HarnessPackageError> {
    let source = fs::read_to_string(path).map_err(|error| {
        HarnessPackageError::new(format!("failed to read {}: {error}", path.display()))
    })?;
    let form =
        crate::yao::parse_one(&source, crate::yao::ParseLimits::default()).map_err(|error| {
            HarnessPackageError::new(format!(
                "{} is not valid typed Yao: {error}",
                path.display()
            ))
        })?;
    match form
        .as_list()
        .and_then(|items| items.first())
        .and_then(crate::yao::Expr::as_symbol)
    {
        Some("eval" | "infer") => Ok(crate::yao::canonical_source(&form)),
        Some(actual) => Err(HarnessPackageError::new(format!(
            "{} must have an (eval ...) or (infer ...) root; found ({actual} ...)",
            path.display()
        ))),
        None => Err(HarnessPackageError::new(format!(
            "{} must contain exactly one (eval ...) or (infer ...)",
            path.display()
        ))),
    }
}

// A native Work entry delivers ordinary text. Never skip a computation,
// lexical capture, typed result or additional effects ceiling to enter Work.
fn is_native_work_task(items: &[crate::yao::Expr]) -> bool {
    use crate::yao::{Atom, AtomKind, Expr};
    let [root, requires, returns, task] = items else {
        return false;
    };
    let Some([req, tools]) = requires.as_list() else {
        return false;
    };
    let Some([ret, ty]) = returns.as_list() else {
        return false;
    };
    root.as_symbol() == Some("infer")
        && req.as_symbol() == Some("requires")
        && matches!(tools.as_list(), Some([name, _, ..]) if name.as_symbol() == Some("tools"))
        && ret.as_symbol() == Some("returns")
        && ty.as_symbol() == Some("String")
        && matches!(task, Expr::Atom(Atom { kind: AtomKind::String, value, .. }) if !value.trim().is_empty())
}

fn program_type_source(
    source: &str,
    native_work: bool,
) -> Result<Option<String>, HarnessPackageError> {
    let form =
        crate::yao::parse_one(source, crate::yao::ParseLimits::default()).map_err(|error| {
            HarnessPackageError::new(format!("Harness entry is not valid typed Yao: {error}"))
        })?;
    let items = form.as_list().ok_or_else(|| {
        HarnessPackageError::new("Harness entry must have an (eval ...) or (infer ...) root")
    })?;
    if native_work && !is_native_work_task(items) {
        return Err(HarnessPackageError::new(
            "work-tools requires (infer (requires (tools NAME...)) (returns String) \"task\")",
        ));
    }
    let mut cursor = 1;
    if items
        .get(cursor)
        .and_then(crate::yao::Expr::as_list)
        .and_then(|parts| parts.first())
        .and_then(crate::yao::Expr::as_symbol)
        == Some("requires")
    {
        cursor += 1;
    }
    Ok(items
        .get(cursor)
        .filter(|item| {
            item.as_list()
                .and_then(|parts| parts.first())
                .and_then(crate::yao::Expr::as_symbol)
                == Some("types")
        })
        .map(crate::yao::canonical_source))
}

fn read_function_artifacts(root: &Path) -> Result<Vec<HarnessFunction>, HarnessPackageError> {
    let directory = root.join("functions");
    if !directory.exists() {
        return Ok(Vec::new());
    }
    if !directory.is_dir() {
        return Err(HarnessPackageError::new(format!(
            "Harness functions path must be a directory: {}",
            directory.display()
        )));
    }
    let canonical_root = fs::canonicalize(root)?;
    let mut paths = fs::read_dir(&directory)?
        .map(|entry| entry.map(|entry| entry.path()))
        .collect::<Result<Vec<_>, _>>()?;
    paths.sort();
    let mut functions = BTreeMap::new();
    for path in paths {
        if path.extension().and_then(|extension| extension.to_str()) != Some("yao") {
            return Err(HarnessPackageError::new(format!(
                "Harness functions directory accepts only .yao files: {}",
                path.display()
            )));
        }
        let canonical_path = fs::canonicalize(&path)?;
        if !canonical_path.starts_with(&canonical_root) || !canonical_path.is_file() {
            return Err(HarnessPackageError::new(format!(
                "Harness function must be a regular file inside the package: {}",
                path.display()
            )));
        }
        let source = fs::read_to_string(&canonical_path)?;
        let form = crate::yao::parse_one(&source, crate::yao::ParseLimits::default()).map_err(
            |error| {
                HarnessPackageError::new(format!(
                    "{} is not a valid HNS function: {error}",
                    path.display()
                ))
            },
        )?;
        let function = parse_harness_function(&form)?;
        if functions.insert(function.name.clone(), function).is_some() {
            return Err(HarnessPackageError::new(
                "directory .hns declares the same fn name more than once",
            ));
        }
    }
    Ok(functions.into_values().collect())
}

fn parse_harness_function(form: &crate::yao::Expr) -> Result<HarnessFunction, HarnessPackageError> {
    let items = form.as_list().ok_or_else(|| {
        HarnessPackageError::new("HNS function artifact must be an (fn ...) list")
    })?;
    if items.first().and_then(crate::yao::Expr::as_symbol) != Some("fn") {
        return Err(HarnessPackageError::new(
            "HNS function artifact must have an (fn ...) root",
        ));
    }
    let name = items
        .get(1)
        .and_then(crate::yao::Expr::as_symbol)
        .ok_or_else(|| HarnessPackageError::new("HNS fn declaration is missing its name"))?
        .to_string();
    let mut visibility = crate::yao::FunctionVisibility::Internal;
    let mut visibility_seen = false;
    let mut body_count = 0usize;
    let mut interface_items = Vec::with_capacity(items.len());
    for (index, item) in items.iter().enumerate() {
        let clause_name = item
            .as_list()
            .and_then(|parts| parts.first())
            .and_then(crate::yao::Expr::as_symbol);
        if clause_name == Some("body") {
            body_count += 1;
            continue;
        }
        if clause_name == Some("visibility") {
            if visibility_seen {
                return Err(HarnessPackageError::new(format!(
                    "HNS fn '{name}' declares visibility more than once"
                )));
            }
            visibility_seen = true;
            let fields = item.as_list().expect("clause inspected above");
            visibility = match fields.get(1).and_then(crate::yao::Expr::as_symbol) {
                Some("internal") if fields.len() == 2 => crate::yao::FunctionVisibility::Internal,
                Some("exported") if fields.len() == 2 => crate::yao::FunctionVisibility::Exported,
                _ => {
                    return Err(HarnessPackageError::new(format!(
                        "HNS fn '{name}' visibility must be internal or exported"
                    )))
                }
            };
        }
        // The first two items are `fn` and its name; every other non-body
        // clause belongs to the public interface representation.
        if index < 2 || clause_name != Some("body") {
            interface_items.push(item.clone());
        }
    }
    if body_count != 1 {
        return Err(HarnessPackageError::new(format!(
            "HNS fn '{name}' must contain exactly one (body EXPR) clause"
        )));
    }
    let interface = crate::yao::Expr::List {
        items: interface_items,
        span: form.span(),
    };
    Ok(HarnessFunction {
        name,
        visibility,
        source: crate::yao::canonical_source(form),
        interface_source: crate::yao::canonical_source(&interface),
    })
}

fn parse_manifest(form: &SExpr) -> Result<HarnessManifest, HarnessPackageError> {
    if root_name(form)? != "manifest" {
        return Err(HarnessPackageError::new(
            "Manifest artifact must have a (manifest ...) root",
        ));
    }
    let SExpr::List(items) = form else {
        unreachable!()
    };
    let id = required_scalar(items, "id")?;
    let version = required_scalar(items, "version")?;
    let title = required_scalar(items, "title")?;
    let entry = optional_scalar(items, "entry")?;
    let metadata = items[1..]
        .iter()
        .filter(|item| {
            !matches!(
                root_name(item).ok(),
                Some("id" | "version" | "title" | "entry" | "capabilities")
            )
        })
        .cloned()
        .collect();
    let (tools, skills, native_work) = parse_capabilities(items)?;
    Ok(HarnessManifest {
        id,
        version,
        title,
        entry,
        metadata,
        native_work,
        tools,
        skills,
    })
}

fn required_scalar(items: &[SExpr], name: &str) -> Result<String, HarnessPackageError> {
    optional_scalar(items, name)?.ok_or_else(|| {
        HarnessPackageError::new(format!("(manifest ...) is missing ({name} VALUE)"))
    })
}

fn optional_scalar(items: &[SExpr], name: &str) -> Result<Option<String>, HarnessPackageError> {
    let mut value = None;
    for item in &items[1..] {
        let SExpr::List(parts) = item else {
            continue;
        };
        if parts.first() != Some(&SExpr::Atom(name.to_string())) {
            continue;
        }
        let [_, SExpr::Atom(found)] = parts.as_slice() else {
            return Err(HarnessPackageError::new(format!(
                "(manifest ... ({name} ...)) must contain exactly one scalar value"
            )));
        };
        if value.replace(found.clone()).is_some() {
            return Err(HarnessPackageError::new(format!(
                "(manifest ...) declares ({name} ...) more than once"
            )));
        }
    }
    Ok(value)
}

fn parse_capabilities(
    items: &[SExpr],
) -> Result<(Vec<String>, Vec<String>, bool), HarnessPackageError> {
    let mut native_work = None;
    let mut seen = false;
    let mut tools = Vec::new();
    let mut skills = Vec::new();
    for item in &items[1..] {
        let SExpr::List(parts) = item else {
            continue;
        };
        if parts.first() != Some(&SExpr::Atom("capabilities".to_string())) {
            continue;
        }
        if seen {
            return Err(HarnessPackageError::new(
                "(manifest ...) may declare (capabilities ...) only once",
            ));
        }
        seen = true;
        for capability in &parts[1..] {
            let SExpr::List(values) = capability else {
                return Err(HarnessPackageError::new(
                    "(capabilities ...) items must be lists",
                ));
            };
            let Some(SExpr::Atom(kind)) = values.first() else {
                return Err(HarnessPackageError::new(
                    "(capabilities ...) item is missing its name",
                ));
            };
            let destination = match kind.as_str() {
                "tools" | "work-tools" => {
                    let is_work = kind == "work-tools";
                    if native_work == Some(true) || (is_work && native_work.is_some()) {
                        return Err(HarnessPackageError::new(
                            "work-tools must be the only tool declaration in capabilities",
                        ));
                    }
                    native_work = Some(is_work);
                    &mut tools
                }
                "skills" => &mut skills,
                _ => continue,
            };
            for value in &values[1..] {
                let SExpr::Atom(value) = value else {
                    return Err(HarnessPackageError::new(format!(
                        "(capabilities ({kind} ...)) accepts only atomic names"
                    )));
                };
                if !destination.contains(value) {
                    destination.push(value.clone());
                }
            }
        }
    }
    let native_work = native_work.unwrap_or(false);
    if native_work
        && (tools.is_empty()
            || tools
                .iter()
                .any(|tool| matches!(tool.as_str(), "eval" | "no_reply")))
    {
        return Err(HarnessPackageError::new(
            "work-tools requires at least one tool and cannot include eval or no_reply",
        ));
    }
    Ok((tools, skills, native_work))
}

fn resolve_package_path(root: &Path, relative: &str) -> Result<PathBuf, HarnessPackageError> {
    let relative = Path::new(relative);
    if relative.is_absolute()
        || relative
            .components()
            .any(|component| matches!(component, Component::ParentDir))
    {
        return Err(HarnessPackageError::new(format!(
            "Harness entry must stay within the package directory: {relative:?}"
        )));
    }
    let path = root.join(relative);
    let canonical_root = fs::canonicalize(root)?;
    let canonical_path = fs::canonicalize(&path).map_err(|error| {
        HarnessPackageError::new(format!(
            "failed to resolve Harness entry {}: {error}",
            path.display()
        ))
    })?;
    if !canonical_path.starts_with(&canonical_root) {
        return Err(HarnessPackageError::new(format!(
            "Harness entry escapes the package directory: {}",
            path.display()
        )));
    }
    Ok(canonical_path)
}

fn validate_program_capabilities(
    manifest: &HarnessManifest,
    declared_tools: Option<&[String]>,
) -> Result<(), HarnessPackageError> {
    let Some(declared_tools) = declared_tools else {
        return Ok(());
    };
    for tool in declared_tools {
        if !manifest.tools.contains(tool) {
            return Err(HarnessPackageError::new(format!(
                "tool '{tool}' declared by program requires is absent from Harness Manifest package capabilities"
            )));
        }
    }
    Ok(())
}

fn validate_model_entry_declaration(
    owner: EvaluationOwner,
    declared_tools: Option<&[String]>,
) -> Result<(), HarnessPackageError> {
    if owner == EvaluationOwner::Model && declared_tools.is_none() {
        return Err(HarnessPackageError::new(
            "Model-owned Harness entry must explicitly declare (requires (tools ...)); an empty list means inference-only",
        ));
    }
    Ok(())
}

fn validate_function_module_declaration(
    function_count: usize,
    declared_tools: Option<&[String]>,
) -> Result<(), HarnessPackageError> {
    if function_count > 0 && declared_tools.is_none() {
        return Err(HarnessPackageError::new(
            "Harnesses with fn declarations must explicitly declare the complete module (requires (tools ...)) upper bound on their entry; an empty tools list is valid for a pure module",
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::memory::sqlite::SqliteStore;

    const SINGLE: &str = r#"
        (manifest
          (id coding)
          (version "1.0.0")
          (title "Coding Harness")
          (capabilities
            (tools read search)
            (skills rust testing)))
        (contract
          (identity "coding"))
        (mind
          (frame (id coding/evidence)))
        (eval
          (requires (tools read))
          (call read (path "README.md")))
    "#;

    const SINGLE_WITH_FUNCTIONS: &str = r#"
        (manifest
          (id coding)
          (version "1.0.0")
          (title "Coding Harness")
          (capabilities (tools read)))
        (contract (identity "coding"))
        (fn private-normalize
          (params (path String))
          (returns String)
          (body path))
        (fn load-file
          (visibility exported)
          (description "Load one file from the bound workspace")
          (params (path String))
          (returns Json)
          (effects (tool read))
          (body (call read (path (private-normalize (path path))))))
        (eval
          (requires (tools read))
          (load-file (path "README.md")))
    "#;

    #[test]
    fn single_file_normalizes_into_one_package() {
        let package = HarnessPackage::from_source("coding.hns", SINGLE).unwrap();
        assert_eq!(package.manifest.id, "coding");
        assert_eq!(package.entry.id, "main");
        assert_eq!(package.entry.owner, EvaluationOwner::Runtime);
        assert_eq!(package.entry.declared_tools, Some(vec!["read".to_string()]));
        assert!(package.mind.is_some());
        assert!(matches!(package.origin, HarnessPackageOrigin::File(_)));
    }

    #[test]
    fn opaque_package_metadata_preserves_identity_without_delivery_policy() {
        let base = "(manifest (id test-reply) (version \"1\") (title \"Test\")) (contract (identity \"test\")) (eval (requires (tools)) \"reply\")";
        let old = HarnessPackage::from_source("test.hns", base).unwrap();
        assert!(old.manifest.metadata.is_empty());
        let source = base.replace("(title \"Test\")", "(title \"Test\") (entry-result reply)");
        let current = HarnessPackage::from_source("test.hns", &source).unwrap();
        assert_eq!(current.manifest.metadata.len(), 1);
        assert_ne!(current.artifact_hash, old.artifact_hash);
        assert_eq!(
            HarnessPackage::from_source("test.hns", &current.loadable_source())
                .unwrap()
                .artifact_hash,
            current.artifact_hash
        );
        assert!(HarnessPackage::from_source(
            "test.hns",
            &source.replace("(entry-result reply)", "(entry-result guess)")
        )
        .is_ok());
        assert!(HarnessPackage::from_source(
            "test.hns",
            &source.replace("(eval (requires (tools))", "(infer (requires (tools))")
        )
        .is_ok());
        let archived = HarnessPackage::from_source(
            "archived.hns",
            include_str!("../../application/harnesses/legacy/script-studio-2.1.0.hns"),
        )
        .unwrap();
        assert_eq!(
            archived.artifact_hash,
            "sha256:700f3d8011bfcf722125f12af336beacc4bf52364e6b2fd29a717f187138ba1d"
        );
    }

    #[test]
    fn yao_comments_do_not_change_harness_artifact_identity() {
        let original = HarnessPackage::from_source("coding.hns", SINGLE_WITH_FUNCTIONS).unwrap();
        let commented = SINGLE_WITH_FUNCTIONS
            .replace("(manifest", "; public example\n(manifest")
            .replace("(body path)", "(body ; internal explanation\n path)");
        let parsed = HarnessPackage::from_source("coding.hns", &commented).unwrap();
        assert_eq!(parsed.artifact_hash, original.artifact_hash);
        assert_eq!(parsed.entry.source, original.entry.source);
        assert_eq!(parsed.functions, original.functions);
    }

    #[test]
    fn single_file_functions_are_sorted_and_export_only_their_interfaces() {
        let package = HarnessPackage::from_source("coding.hns", SINGLE_WITH_FUNCTIONS).unwrap();
        assert_eq!(
            package
                .functions
                .iter()
                .map(|function| function.name.as_str())
                .collect::<Vec<_>>(),
            vec!["load-file", "private-normalize"]
        );
        let exported = package
            .functions
            .iter()
            .find(|function| function.name == "load-file")
            .unwrap();
        assert_eq!(
            exported.visibility,
            crate::yao::FunctionVisibility::Exported
        );
        assert!(exported.interface_source.contains("(description "));
        assert!(!exported.interface_source.contains("(body "));
        let private = package
            .functions
            .iter()
            .find(|function| function.name == "private-normalize")
            .unwrap();
        assert_eq!(private.visibility, crate::yao::FunctionVisibility::Internal);
    }

    #[test]
    fn entry_nominal_types_are_shared_with_the_bound_function_module() {
        let source = SINGLE_WITH_FUNCTIONS.replace(
            "(requires (tools read))\n          (load-file",
            "(requires (tools read))\n          (types (record Receipt (path String) (verified Bool)))\n          (load-file",
        );
        let package = HarnessPackage::from_source("coding.hns", &source).unwrap();
        assert_eq!(
            package.entry.type_source.as_deref(),
            Some("(types (record Receipt (path String) (verified Bool)))")
        );
        let registry = HarnessRegistry::default();
        registry.register_package(package).unwrap();
        let harness = registry.get("coding", "1.0.0").unwrap();
        assert_eq!(
            harness.type_sources(),
            vec!["(types (record Receipt (path String) (verified Bool)))".to_string()]
        );
    }

    #[test]
    fn function_module_requires_an_explicit_entry_tool_upper_bound() {
        let source = SINGLE_WITH_FUNCTIONS.replace("(requires (tools read))", "");
        let error = HarnessPackage::from_source("coding.hns", &source)
            .unwrap_err()
            .to_string();
        assert!(
            error.contains("must explicitly declare the complete module"),
            "{error}"
        );
    }

    #[test]
    fn directory_and_single_file_share_the_same_logical_fields() {
        let directory = tempfile::tempdir().unwrap();
        let root = directory.path().join("coding.hns");
        fs::create_dir_all(root.join("programs")).unwrap();
        fs::write(
            root.join("manifest.yao"),
            r#"(manifest
                (id coding)
                (version "1.0.0")
                (title "Coding Harness")
                (entry "programs/main.yao")
                (capabilities (tools read search) (skills rust testing)))"#,
        )
        .unwrap();
        fs::write(
            root.join("contract.yao"),
            r#"(contract (identity "coding"))"#,
        )
        .unwrap();
        fs::write(
            root.join("mind.yao"),
            r#"(mind (frame (id coding/evidence)))"#,
        )
        .unwrap();
        fs::write(
            root.join("programs/main.yao"),
            r#"(eval (requires (tools read)) (call read (path "README.md")))"#,
        )
        .unwrap();

        let package = HarnessPackage::load(&root).unwrap();
        let single = HarnessPackage::from_source("coding.hns", SINGLE).unwrap();
        assert_eq!(package.manifest.id, single.manifest.id);
        assert_eq!(package.manifest.version, single.manifest.version);
        assert_eq!(package.contract, single.contract);
        assert_eq!(package.mind, single.mind);
        assert_eq!(package.entry.owner, single.entry.owner);
        assert_eq!(package.entry.declared_tools, single.entry.declared_tools);
        assert!(matches!(package.origin, HarnessPackageOrigin::Directory(_)));
    }

    #[test]
    fn directory_and_single_file_functions_have_one_logical_identity() {
        let directory = tempfile::tempdir().unwrap();
        let root = directory.path().join("coding.hns");
        fs::create_dir_all(root.join("programs")).unwrap();
        fs::create_dir_all(root.join("functions")).unwrap();
        fs::write(
            root.join("manifest.yao"),
            r#"(manifest
                (id coding)
                (version "1.0.0")
                (title "Coding Harness")
                (entry "programs/main.yao")
                (capabilities (tools read)))"#,
        )
        .unwrap();
        fs::write(root.join("contract.yao"), "(contract (identity coding))").unwrap();
        fs::write(
            root.join("functions/private-normalize.yao"),
            r#"(fn private-normalize
                (params (path String))
                (returns String)
                (body path))"#,
        )
        .unwrap();
        fs::write(
            root.join("functions/load-file.yao"),
            r#"(fn load-file
                (visibility exported)
                (description "Load one file from the bound workspace")
                (params (path String))
                (returns Json)
                (effects (tool read))
                (body (call read (path (private-normalize (path path))))))"#,
        )
        .unwrap();
        fs::write(
            root.join("programs/main.yao"),
            r#"(eval
                (requires (tools read))
                (load-file (path "README.md")))"#,
        )
        .unwrap();

        let directory_package = HarnessPackage::load(&root).unwrap();
        let single_package =
            HarnessPackage::from_source("coding.hns", SINGLE_WITH_FUNCTIONS).unwrap();
        assert_eq!(directory_package.functions, single_package.functions);
        assert_eq!(
            directory_package.canonical_source(),
            single_package.canonical_source()
        );
        assert_eq!(
            directory_package.artifact_hash,
            single_package.artifact_hash
        );
    }

    #[test]
    fn duplicate_or_unknown_top_level_artifacts_are_rejected() {
        let duplicate = format!("{SINGLE}\n(contract (identity duplicate))");
        assert!(HarnessPackage::from_source("coding.hns", &duplicate)
            .unwrap_err()
            .to_string()
            .contains("may contain only one"));
        let unknown = format!("{SINGLE}\n(prompt \"hidden side channel\")");
        assert!(HarnessPackage::from_source("coding.hns", &unknown)
            .unwrap_err()
            .to_string()
            .contains("unknown top-level artifact"));
    }

    #[test]
    fn directory_entry_cannot_escape_the_package() {
        let directory = tempfile::tempdir().unwrap();
        let root = directory.path().join("coding.hns");
        fs::create_dir_all(&root).unwrap();
        fs::write(
            root.join("manifest.yao"),
            r#"(manifest
                (id coding)
                (version "1")
                (title "Coding")
                (entry "../outside.yao"))"#,
        )
        .unwrap();
        fs::write(root.join("contract.yao"), "(contract)").unwrap();
        let error = HarnessPackage::load(&root).unwrap_err().to_string();
        assert!(error.contains("within the package directory"), "{error}");
    }

    #[test]
    fn a_loaded_package_registers_at_the_existing_boundary() {
        let package = HarnessPackage::from_source("coding.hns", SINGLE).unwrap();
        let registry = HarnessRegistry::default();
        registry.register_package(package).unwrap();
        let descriptor = registry.descriptors().pop().unwrap();
        assert_eq!(descriptor.id, "coding");
        assert!(descriptor.capabilities.contains(&"read".to_string()));
        assert_eq!(
            registry.get("coding", "1.0.0").unwrap().compact_contract(),
            "(contract (identity coding))"
        );
    }

    #[test]
    fn package_hash_is_independent_from_whitespace_and_origin_path() {
        let first = HarnessPackage::from_source("first.hns", SINGLE).unwrap();
        let second = HarnessPackage::from_source(
            "elsewhere.hns",
            &first.canonical_source().replace('\n', "\n\n"),
        )
        .unwrap();
        assert_eq!(first.artifact_hash, second.artifact_hash);
        assert_eq!(first.canonical_source(), second.canonical_source());
    }

    #[test]
    fn function_body_is_part_of_the_immutable_package_identity() {
        let first = HarnessPackage::from_source("coding.hns", SINGLE_WITH_FUNCTIONS).unwrap();
        let changed = HarnessPackage::from_source(
            "coding.hns",
            &SINGLE_WITH_FUNCTIONS.replace("(body path)", "(body (concat path \".bak\"))"),
        )
        .unwrap();
        assert_ne!(first.artifact_hash, changed.artifact_hash);
    }

    #[test]
    fn typed_program_string_identity_survives_package_normalization() {
        let source = SINGLE.replace("\"README.md\"", "\"/tmp/no-spaces.txt\"");
        let package = HarnessPackage::from_source("coding.hns", &source).unwrap();

        assert!(package.entry.source.contains("\"/tmp/no-spaces.txt\""));
        assert!(!package.entry.source.contains("(path /tmp/no-spaces.txt)"));
        assert_eq!(
            inspect_program_source(&package.entry.source).unwrap().owner,
            EvaluationOwner::Runtime
        );
    }

    #[test]
    fn native_work_is_explicit_hash_bound_and_only_accepts_literal_text_tasks() {
        let source = r#"(manifest (id interactive) (version "1") (title "Test")
                         (capabilities (work-tools read search)))
                        (contract (identity "test"))
                        (infer (requires (tools read)) (returns String) "inspect")"#;
        let package = HarnessPackage::from_source("work.hns", source).unwrap();
        assert!(package.manifest.native_work);
        let recovered =
            HarnessPackage::from_source("work.hns", &package.loadable_source()).unwrap();
        assert_eq!(recovered.artifact_hash, package.artifact_hash);
        assert!(recovered.manifest.native_work);
        let ordinary =
            HarnessPackage::from_source("plain.hns", &source.replace("work-tools", "tools"))
                .unwrap();
        assert!(!ordinary.manifest.native_work);
        assert_ne!(ordinary.artifact_hash, package.artifact_hash);
        for (before, after) in [
            ("work-tools read search", "work-tools"),
            ("work-tools read search", "work-tools read eval"),
            ("work-tools read search", "tools read) (work-tools read"),
            ("work-tools read search", "work-tools read) (tools read"),
            ("(tools read)", "(tools)"),
            ("(tools read)", "(tools write)"),
            ("(tools read)", "(tools read) (effects)"),
            ("(returns String)", "(returns Json)"),
            ("(infer", "(eval"),
            (r#""inspect""#, r#"(call read (path "README.md"))"#),
            (r#""inspect""#, r#"(infer "child")"#),
        ] {
            let invalid = source.replace(before, after);
            assert!(
                HarnessPackage::from_source("bad.hns", &invalid).is_err(),
                "{invalid}"
            );
        }
    }

    #[test]
    fn model_owned_entry_requires_an_explicit_tool_upper_bound() {
        let source = SINGLE
            .replace("(capabilities\n            (tools read search)\n            (skills rust testing))", "(capabilities (tools read search) (skills rust testing))")
            .replace(
                "(eval\n          (requires (tools read))\n          (call read (path \"README.md\")))",
                "(infer (returns String) \"decide\")",
            );
        let error = HarnessPackage::from_source("coding.hns", &source)
            .unwrap_err()
            .to_string();
        assert!(
            error.contains("must explicitly declare (requires (tools ...))"),
            "{error}"
        );

        let pure = source.replace(
            "(infer (returns String) \"decide\")",
            "(infer (requires (tools)) (returns String) \"decide\")",
        );
        HarnessPackage::from_source("coding.hns", &pure).unwrap();
    }

    #[test]
    fn registry_accepts_idempotent_same_package_and_rejects_version_replacement() {
        let registry = HarnessRegistry::default();
        let package = HarnessPackage::from_source("coding.hns", SINGLE).unwrap();
        registry.register_package(package.clone()).unwrap();
        registry.register_package(package).unwrap();

        let changed = HarnessPackage::from_source(
            "coding.hns",
            &SINGLE.replace("(identity \"coding\")", "(identity \"changed\")"),
        )
        .unwrap();
        let error = registry.register_package(changed).unwrap_err();
        assert!(error.to_string().contains("different artifact"));
    }

    #[test]
    fn a_program_can_only_narrow_manifest_capabilities() {
        let source = SINGLE.replace("(requires (tools read))", "(requires (tools read exec))");
        let error = HarnessPackage::from_source("coding.hns", &source)
            .unwrap_err()
            .to_string();
        assert!(error.contains("'exec'"), "{error}");
        assert!(error.contains("package capabilities"), "{error}");
    }

    #[tokio::test]
    async fn package_catalog_and_objective_binding_survive_store_reopen() {
        let directory = tempfile::tempdir().unwrap();
        let database = directory.path().join("harness-catalog.db");
        let package = HarnessPackage::from_source("coding.hns", SINGLE).unwrap();
        let registry = HarnessRegistry::default();
        let registered = registry.register_package(package.clone()).unwrap();

        {
            let store = SqliteStore::new(database.to_str().unwrap()).await.unwrap();
            assert!(persist_harness_package(&store, &package).await.unwrap());
            assert!(!persist_harness_package(&store, &package).await.unwrap());
            let binding = persist_objective_harness_binding(
                &store,
                "context-1",
                "objective-1",
                registry.get("coding", "1.0.0").unwrap().as_ref(),
            )
            .await
            .unwrap();
            assert_eq!(binding.artifact_hash, registered.artifact_hash);
        }

        let reopened = SqliteStore::new(database.to_str().unwrap()).await.unwrap();
        let loaded = load_persisted_harness_packages(&reopened).await.unwrap();
        assert_eq!(loaded.len(), 1);
        assert_eq!(loaded[0].artifact_hash, package.artifact_hash);
        assert_eq!(loaded[0].canonical_source(), package.canonical_source());

        let binding = load_objective_harness_binding(&reopened, "context-1", "objective-1")
            .await
            .unwrap()
            .unwrap();
        assert_eq!(binding.harness_id, "coding");
        assert_eq!(binding.harness_version, "1.0.0");
        assert_eq!(binding.scope, HarnessBindingScope::ObjectiveDefault);
        assert_eq!(binding.evaluation_id, None);

        let evaluation = persist_evaluation_harness_binding(
            &reopened,
            "context-1",
            "evaluation-2",
            Some("objective-1"),
            Some("objective-1"),
            registry.get("coding", "1.0.0").unwrap().as_ref(),
        )
        .await
        .unwrap();
        assert_eq!(evaluation.scope, HarnessBindingScope::Evaluation);
        assert_eq!(evaluation.evaluation_id.as_deref(), Some("evaluation-2"));
        assert_eq!(
            load_evaluation_harness_binding(&reopened, "evaluation-2")
                .await
                .unwrap(),
            Some(evaluation)
        );
    }

    #[tokio::test]
    async fn package_functions_survive_catalog_reopen_byte_for_byte() {
        let directory = tempfile::tempdir().unwrap();
        let database = directory.path().join("harness-functions.db");
        let package = HarnessPackage::from_source("coding.hns", SINGLE_WITH_FUNCTIONS).unwrap();

        {
            let store = SqliteStore::new(database.to_str().unwrap()).await.unwrap();
            assert!(persist_harness_package(&store, &package).await.unwrap());
        }

        let reopened = SqliteStore::new(database.to_str().unwrap()).await.unwrap();
        let loaded = load_persisted_harness_packages(&reopened).await.unwrap();
        assert_eq!(loaded.len(), 1);
        assert_eq!(loaded[0].functions, package.functions);
        assert_eq!(loaded[0].artifact_hash, package.artifact_hash);
        assert_eq!(loaded[0].canonical_source(), package.canonical_source());
    }
}
