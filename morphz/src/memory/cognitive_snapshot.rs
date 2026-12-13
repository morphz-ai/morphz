//! Immutable snapshot locators. Only metadata is stored here: frame bodies
//! are addressed by the pinned Mind revision, observations by Event identity.
use crate::context_store::ContextStateHead;
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use sqlx::Row;

type Error = Box<dyn std::error::Error + Send + Sync>;

pub(crate) const MAX_MEMBERS: usize = 16_384;
pub(crate) const MAX_METADATA_BYTES: usize = 8 * 1024 * 1024;
pub(crate) const MAX_MEMBER_BYTES: usize = 4096;
const MAX_OPEN_PER_SESSION: i64 = 64;
const HANDLE_LIFETIME_HOURS: i64 = 24;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct Scope {
    pub context_id: String,
    pub session_id: String,
    pub principal_id: String,
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct Capture {
    pub scope: Scope,
    pub expected_mind_version: u64,
    pub through: u64,
    pub event_visibility: Option<String>,
    pub visibility_fingerprint: String,
    pub command: String,
    #[serde(default)]
    pub(crate) invoking_event: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct Receipt {
    pub snapshot_id: String,
    pub mind_version: u64,
    pub event_watermark: u64,
    pub manifest_digest: String,
    pub expires_at: DateTime<Utc>,
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct Snapshot {
    pub receipt: Receipt,
    pub owner: Scope,
    pub agent_id: String,
    pub bound_at: String,
    pub head: ContextStateHead,
    pub ast_revision: u64,
    pub visibility_fingerprint: String,
    pub counts: [usize; 3],
}
#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Collection {
    Mind,
    Relations,
    Inbox,
}
impl Collection {
    pub fn index(self) -> usize {
        match self {
            Self::Mind => 0,
            Self::Relations => 1,
            Self::Inbox => 2,
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Member {
    Source {
        frame: String,
        source: String,
        source_kind: Collection,
    },
    Frame {
        id: String,
        revision: u64,
        retired: bool,
        retiring: bool,
        protected: bool,
    },
    Relation {
        from: String,
        #[serde(rename = "type")]
        relation: String,
        to: String,
        revision: u64,
    },
    Observation {
        id: String,
        sequence: u64,
        content_digest: String,
        protected: bool,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct Directory {
    pub snapshot_id: String,
    pub collection: Collection,
    pub cursor: Option<String>,
    pub limit: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct Page {
    pub items: Vec<Member>,
    pub next_cursor: Option<String>,
}

#[derive(Debug, Clone)]
pub struct Prepared {
    pub sources: Vec<Member>,
    pub capture: Capture,
    pub head: ContextStateHead,
    pub frames: Vec<Member>,
    pub relations: Vec<Member>,
    pub protected: std::collections::BTreeSet<String>,
}

pub(crate) const SCHEMA:&[&str]=&[
"CREATE TABLE IF NOT EXISTS cognitive_observation_versions (
    event_id TEXT PRIMARY KEY,digest TEXT NOT NULL)",
"CREATE TABLE IF NOT EXISTS cognitive_snapshots (
    id TEXT PRIMARY KEY, context_id TEXT NOT NULL, session_id TEXT NOT NULL,
    principal_id TEXT NOT NULL, agent_id TEXT NOT NULL, bound_at TEXT NOT NULL,
    command_key TEXT NOT NULL UNIQUE, request_hash TEXT NOT NULL,
    digest TEXT NOT NULL, receipt TEXT NOT NULL, expires_at BIGINT NOT NULL,
    released BIGINT NOT NULL DEFAULT 0 CHECK(released IN (0,1)))",
"CREATE INDEX IF NOT EXISTS idx_cognitive_snapshot_owner
 ON cognitive_snapshots(session_id, released, expires_at, id)",
"CREATE INDEX IF NOT EXISTS idx_cognitive_snapshot_digest ON cognitive_snapshots(digest, id)",
"CREATE TABLE IF NOT EXISTS cognitive_manifest_epochs (
    session_id TEXT PRIMARY KEY, revision BIGINT NOT NULL)",
"CREATE TABLE IF NOT EXISTS cognitive_manifest_pins (
    owner TEXT PRIMARY KEY, digest TEXT NOT NULL)",
"CREATE INDEX IF NOT EXISTS idx_cognitive_manifest_pin ON cognitive_manifest_pins(digest,owner)",
"CREATE TABLE IF NOT EXISTS cognitive_manifest_gc (
    session_id TEXT NOT NULL, digest TEXT NOT NULL, PRIMARY KEY(session_id,digest))",
"CREATE TABLE IF NOT EXISTS cognitive_manifest_members (
    digest TEXT NOT NULL, collection BIGINT NOT NULL, ordinal BIGINT NOT NULL,
    identity TEXT NOT NULL, descriptor TEXT NOT NULL, PRIMARY KEY(digest,collection,ordinal),
    UNIQUE(digest,collection,identity))",
];

pub(crate) fn hash<T: Serialize>(domain: &[u8], value: &T) -> Result<String, Error> {
    let mut digest = Sha256::new();
    digest.update(domain);
    digest.update([0]);
    digest.update(serde_json::to_vec(value)?);
    Ok(format!("sha256:{:x}", digest.finalize()))
}

impl Capture {
    pub(crate) fn key(&self) -> Result<String, Error> {
        if self.command.trim().is_empty() || self.command.len() > 512 {
            return Err("Invalid snapshot command identity".into());
        }
        hash(b"snapshot-command-v1", &(&self.scope, &self.command))
    }
}
impl Snapshot {
    pub(crate) fn check_visibility(&self, scope: &Scope) -> Result<(), Error> {
        if scope != &self.owner
            || self.head.context_id != scope.context_id
            || self.receipt.mind_version != self.head.revision
            || self
                .counts
                .iter()
                .try_fold(0usize, |a, &b| a.checked_add(b))
                .is_none_or(|n| n > MAX_MEMBERS)
            || self.receipt.expires_at <= Utc::now()
        {
            return Err("Cognitive snapshot unavailable".into());
        }
        Ok(())
    }

    fn cursor(&self, collection: Collection, after: usize) -> Result<String, Error> {
        Ok(format!(
            "{after}.{}",
            hash(
                b"snapshot-page-v1",
                &(&self.receipt, &self.owner, collection, after)
            )?
        ))
    }

    fn start(&self, request: &Directory) -> Result<usize, Error> {
        if !(1..=100).contains(&request.limit) {
            return Err("Snapshot page limit must be 1..100".into());
        }
        let Some(cursor) = &request.cursor else {
            return Ok(0);
        };
        let (n, _) = cursor.split_once('.').ok_or("Invalid snapshot cursor")?;
        let n = n.parse::<usize>()?;
        if n == 0
            || n >= self.counts[request.collection.index()]
            || self.cursor(request.collection, n)? != *cursor
        {
            return Err("Invalid snapshot cursor".into());
        }
        Ok(n)
    }
}

const AUTH: &str =
    "SELECT s.agent_id,b.bound_at,h.revision,h.state_hash,h.head_event_id,h.updated_at,
 d.revision AS ast_revision
 FROM sessions s JOIN agents a ON a.id=s.agent_id
 JOIN cognitive_contexts c ON c.id=s.context_id AND c.agent_id=s.agent_id
 JOIN contextdb_contexts d ON d.context_id=c.id AND d.agent_id=s.agent_id AND d.tenant_id=s.agent_id
 JOIN contextdb_runtime_heads h ON h.context_id=c.id
 JOIN session_principal_bindings b ON b.session_id=s.id
 WHERE c.id=$1 AND s.id=$2 AND b.principal_id=$3 AND b.unbound_at IS NULL
 AND s.status='active' AND c.status='active' AND a.status='active'";

const READ:&str="SELECT x.receipt,x.request_hash,x.released,x.expires_at,x.digest,x.id
 FROM cognitive_snapshots x JOIN sessions s ON s.id=x.session_id AND s.context_id=x.context_id AND s.agent_id=x.agent_id
 JOIN agents a ON a.id=x.agent_id JOIN cognitive_contexts c ON c.id=x.context_id AND c.agent_id=x.agent_id
 JOIN session_principal_bindings b ON b.session_id=x.session_id AND b.principal_id=x.principal_id AND b.bound_at=x.bound_at
 WHERE x.context_id=$1 AND x.session_id=$2 AND x.principal_id=$3 AND b.unbound_at IS NULL
 AND s.status='active' AND a.status='active' AND c.status='active'";

const SQLITE_INBOX:&str="SELECT p.event_sequence,p.event_id,v.digest AS content_digest,
 CASE WHEN e.id IS NOT NULL AND e.rowid=p.event_sequence AND p.event_sequence<=$3 THEN 1 ELSE 0 END AS valid
 FROM session_projections p INDEXED BY idx_session_projections_context_session_sequence
 LEFT JOIN events e ON e.id=p.event_id AND e.context_id=p.context_id AND e.session_id=p.session_id
 LEFT JOIN cognitive_observation_versions v ON v.event_id=p.event_id
 WHERE p.context_id=$1 AND p.session_id=$2
 AND NOT COALESCE(e.id=$5 AND e.topic='chat/assistant_call' AND p.event_sequence>$3,0)
 ORDER BY p.event_sequence LIMIT $4";
const PG_INBOX:&str="SELECT p.event_sequence,p.event_id,v.digest AS content_digest,
 CASE WHEN e.id IS NOT NULL AND e.sequence=p.event_sequence AND p.event_sequence<=$3
 AND pg_visible_in_snapshot(e.append_xid,CAST($5 AS pg_snapshot)) THEN 1 ELSE 0 END AS valid
 FROM session_projections p LEFT JOIN events e ON e.id=p.event_id AND e.context_id=p.context_id AND e.session_id=p.session_id
 LEFT JOIN cognitive_observation_versions v ON v.event_id=p.event_id
 WHERE p.context_id=$1 AND p.session_id=$2
 AND NOT COALESCE(e.id=$6 AND e.topic='chat/assistant_call' AND p.event_sequence>$3,false)
 ORDER BY p.event_sequence LIMIT $4";

const PAGE_SQL: &str = "SELECT ordinal,descriptor FROM cognitive_manifest_members
 WHERE digest=$1 AND collection=$2 AND ordinal >= $3 ORDER BY ordinal LIMIT $4";

fn random_handle() -> Result<String, Error> {
    use base64::Engine;
    let mut bytes = [0u8; 24];
    getrandom::fill(&mut bytes).map_err(|_| "Snapshot entropy unavailable")?;
    Ok(format!(
        "snap_{}",
        base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes)
    ))
}

pub(crate) fn manifest_key(
    head: &ContextStateHead,
    session: &str,
    frames: &[Member],
    relations: &[Member],
    inbox: &[Member],
) -> Result<String, Error> {
    hash(
        b"cognitive-manifest-v1",
        &(
            &head.context_id,
            session,
            head.revision,
            &head.state_hash,
            frames,
            relations,
            inbox,
        ),
    )
}

// A projection may be stored as a compact pointer. Compare that pointer
// with the same content-derived identity after ordinary Event expansion.
pub(crate) fn observation_version(
    actor: &str,
    kind: &str,
    topic: &str,
    payload: &serde_json::Map<String, serde_json::Value>,
) -> Result<String, Error> {
    use super::cognitive_branch::{BODY, PROJECTION_ROUTE};
    let mut attrs = payload.clone();
    if actor == "System-ContextProjection"
        && topic == "context/projected_observation"
        && !attrs.contains_key(BODY)
    {
        if let Some(origin) = payload.get("source_context_id") {
            let body = attrs
                .iter()
                .filter(|(k, _)| !PROJECTION_ROUTE.contains(&k.as_str()))
                .map(|(k, v)| (k.clone(), v.clone()))
                .collect::<serde_json::Map<_, _>>();
            attrs.retain(|k, _| PROJECTION_ROUTE.contains(&k.as_str()));
            attrs.insert(
                BODY.into(),
                serde_json::json!(hash(b"session-projection-v1", &(origin, &body))?),
            );
        }
    }
    hash(b"observation-v1", &(actor, kind, topic, attrs))
}

fn identity(member: &Member) -> String {
    match member {
        Member::Source { frame, source, .. } => {
            crate::context_store::relation_logical_id(frame, "from", source)
        }
        Member::Frame { id, .. } | Member::Observation { id, .. } => id.clone(),
        Member::Relation {
            from, relation, to, ..
        } => crate::context_store::relation_logical_id(from, relation, to),
    }
}

macro_rules! backend {
    ($module:ident,$db:ty,$inbox:expr,$lock:expr,$begin:expr,$bind_visibility:expr) => {
        pub(crate) mod $module {
            use super::*;
            type Pool = sqlx::Pool<$db>;
            type Tx<'a>=sqlx::Transaction<'a,$db>;
            async fn observation_versions(
                tx: &mut Tx<'_>,
                scope: &Scope,
                ids: &[String],
            ) -> Result<std::collections::HashMap<String, String>, Error> {
                let mut left = 64 * 1024 * 1024i64;
                let mut versions = std::collections::HashMap::new();
                for chunk in ids.chunks(4) {
                    let length = if $bind_visibility {
                        "octet_length(CAST(payload AS TEXT))"
                    } else {
                        "length(CAST(payload AS blob))"
                    };
                    let mut sql = sqlx::QueryBuilder::<$db>::new("SELECT id,actor,type,topic,CASE WHEN ");
                    sql.push(length).push(" <= 16777216 THEN CAST(payload AS TEXT) END AS payload FROM events WHERE context_id=").push_bind(&scope.context_id).push(" AND session_id=").push_bind(&scope.session_id).push(" AND id IN (");
                    let mut list = sql.separated(",");
                    for id in chunk {
                        list.push_bind(id);
                    }
                    sql.push(") LIMIT 4");
                    let mut values = vec![];
                    for row in sql.build().fetch_all(&mut **tx).await? {
                        let id = row.try_get::<String, _>("id")?;
                        let payload = row
                            .try_get::<Option<String>, _>("payload")?
                            .ok_or("Snapshot observation too large")?;
                        left = left
                            .checked_sub(payload.len() as i64)
                            .filter(|x| *x >= 0)
                            .ok_or("Snapshot observation budget exceeded")?;
                        let digest = observation_version(
                            &row.try_get::<String, _>("actor")?,
                            &row.try_get::<String, _>("type")?,
                            &row.try_get::<String, _>("topic")?,
                            &serde_json::from_str(&payload)?,
                        )?;
                        versions.insert(id.clone(), digest.clone());
                        values.push((id, digest));
                    }
                    if values.len() != chunk.len() {
                        return Err("Snapshot observation missing".into());
                    }
                    let mut put = sqlx::QueryBuilder::<$db>::new(
                        "INSERT INTO cognitive_observation_versions(event_id,digest) ",
                    );
                    put.push_values(&values, |mut row, (id, digest)| {
                        row.push_bind(id).push_bind(digest);
                    });
                    put.push(" ON CONFLICT(event_id) DO NOTHING")
                        .build()
                        .execute(&mut **tx)
                        .await?;
                }
                Ok(versions)
            }

            async fn authority(tx:&mut Tx<'_>,scope:&Scope,locked:bool)->Result<(String,String,ContextStateHead,u64),Error>{
                let statement=if locked {format!("{}{}",AUTH,$lock)} else {AUTH.to_string()};
                let row=sqlx::query(&statement).bind(&scope.context_id).bind(&scope.session_id).bind(&scope.principal_id)
                    .fetch_optional(&mut **tx).await?.ok_or("Cognitive snapshot unavailable")?;
                Ok((row.try_get("agent_id")?,row.try_get("bound_at")?,ContextStateHead{
                    context_id:scope.context_id.clone(),
                    revision:u64::try_from(row.try_get::<i64,_>("revision")?)?,
                    state_hash:row.try_get("state_hash")?,
                    head_event_id:row.try_get("head_event_id")?,
                    updated_at:row.try_get::<String,_>("updated_at")?.parse()?,
                },u64::try_from(row.try_get::<i64,_>("ast_revision")?)?))
            }

            pub(crate) async fn head(pool:&Pool,scope:&Scope)->Result<ContextStateHead,Error>{
                let mut tx=pool.begin().await?;
                let (_,_,head,_)=authority(&mut tx,scope,false).await?;
                tx.commit().await?;
                Ok(head)
            }
            async fn authorized(tx:&mut Tx<'_>,scope:&Scope,key:&str,request:Option<&str>)->Result<Option<Snapshot>,Error>{
                let sql=if request.is_some(){format!("{READ} AND x.command_key=$4")}else{format!("{READ} AND x.id=$4")};
                let Some(row)=sqlx::query(&sql).bind(&scope.context_id).bind(&scope.session_id).bind(&scope.principal_id)
                    .bind(key).fetch_optional(&mut **tx).await? else{return Ok(None)};
                if request.is_some_and(|value|value!=row.get::<String,_>("request_hash")) {
                    return Err("Snapshot command identity conflict".into());
                }
                let snapshot:Snapshot=serde_json::from_str(&row.try_get::<String,_>("receipt")?)?;
                snapshot.check_visibility(scope)?;
                if row.try_get::<i64,_>("released")? != 0 || snapshot.receipt.snapshot_id!=row.try_get::<String,_>("id")?
                    || snapshot.receipt.expires_at.timestamp_millis()!=row.try_get::<i64,_>("expires_at")?
                    || snapshot.receipt.manifest_digest!=row.try_get::<String,_>("digest")?{
                    return Err("Cognitive snapshot unavailable".into());
                }
                Ok(Some(snapshot))
            }

            // A waiter on a PG Session lock may still have a stale repeatable-read
            // snapshot. Touching the epoch also conflicts at the MVCC level.
            async fn serialize(tx:&mut Tx<'_>,session:&str)->Result<(),Error>{
                sqlx::query("INSERT INTO cognitive_manifest_epochs(session_id,revision) VALUES($1,1)
                    ON CONFLICT(session_id) DO UPDATE SET revision=cognitive_manifest_epochs.revision+1")
                    .bind(session).execute(&mut **tx).await?;
                Ok(())
            }

            pub(crate) async fn pin_branch(tx:&mut Tx<'_>,scope:&Scope,id:&str,ctx:&str,command:&str)->Result<Snapshot,Error>{
                let (_,bound_at,_,_)=authority(tx,scope,true).await?;
                serialize(tx,&scope.session_id).await?;
                let snapshot=authorized(tx,scope,id,None).await?.ok_or("Cognitive snapshot unavailable")?;
                if snapshot.bound_at!=bound_at{return Err("Branch authority changed".into());}
                let pin=sqlx::query("INSERT INTO cognitive_manifest_pins(owner,digest)
                    SELECT $1,digest FROM cognitive_manifest_pins WHERE owner=$2 AND digest=$3")
                    .bind(format!("branch:{ctx}")).bind(id).bind(&snapshot.receipt.manifest_digest)
                    .execute(&mut **tx).await?;
                if pin.rows_affected()!=1{return Err("Snapshot retention lost".into());}
                // Only delegate's private capture has this command key. Transfer
                // its pin in the same transaction; never close an explicit handle.
                let key=hash(b"snapshot-command-v1", &(scope,format!("implicit:{command}")))?;
                if sqlx::query("UPDATE cognitive_snapshots SET released=1 WHERE id=$1 AND command_key=$2 AND released=0")
                    .bind(id).bind(key).execute(&mut **tx).await?.rows_affected()==1 {
                    unpin(tx,&scope.session_id,id).await?;
                }
                Ok(snapshot)
            }

            pub(crate) async fn existing(pool:&Pool,capture:&Capture)->Result<Option<Receipt>,Error>{
                let key=capture.key()?;
                let request_hash=hash(b"snapshot-request-v1",capture)?;
                let mut tx=pool.begin().await?;
                let existing=authorized(&mut tx,&capture.scope,&key,Some(&request_hash)).await?;
                tx.commit().await?;
                Ok(existing.map(|snapshot|snapshot.receipt))
            }

            pub(crate) async fn get(pool:&Pool,scope:&Scope,id:&str)->Result<Snapshot,Error>{
                let mut tx=pool.begin().await?;
                let pinned=authorized(&mut tx,scope,id,None).await?.ok_or("Cognitive snapshot unavailable")?;
                tx.commit().await?;
                Ok(pinned)
            }

            pub(crate) async fn list(pool:&Pool,scope:&Scope,page:&Directory)->Result<Page,Error>{
                let mut tx=pool.begin().await?;
                let pinned=authorized(&mut tx,scope,&page.snapshot_id,None).await?.ok_or("Cognitive snapshot unavailable")?;
                let offset=pinned.start(page)?;
                let index=page.collection.index();
                let total=pinned.counts[index];
                let rows=sqlx::query(PAGE_SQL)
                    .bind(&pinned.receipt.manifest_digest).bind(index as i64)
                    .bind(offset as i64).bind(page.limit as i64)
                    .fetch_all(&mut *tx).await?;
                if rows.len()!=page.limit.min(total-offset) {
                    return Err("Incomplete snapshot directory".into());
                }
                let mut items=Vec::with_capacity(rows.len());
                for row in rows {
                    let body:String=row.try_get("descriptor")?;
                    if row.try_get::<i64,_>("ordinal")? != (offset+items.len()) as i64 || body.len()>MAX_MEMBER_BYTES {
                        return Err("Invalid snapshot directory entry".into());
                    }
                    items.push(serde_json::from_str(&body)?);
                }
                tx.commit().await?;
                let end=offset+items.len();
                let next_cursor=if end<total {Some(pinned.cursor(page.collection,end)?)} else {None};
                Ok(Page{items,next_cursor})
            }

            async fn unpin(tx:&mut Tx<'_>,session:&str,owner:&str)->Result<(),Error>{
                sqlx::query("INSERT INTO cognitive_manifest_gc(session_id,digest)
                   SELECT $1,digest FROM cognitive_manifest_pins WHERE owner=$2
                   ON CONFLICT(session_id,digest) DO NOTHING")
                   .bind(session).bind(owner).execute(&mut **tx).await?;
                sqlx::query("DELETE FROM cognitive_manifest_pins WHERE owner=$1")
                    .bind(owner).execute(&mut **tx).await?;
                Ok(())
            }

            // Bounded work on writes only. A repeat release resumes interrupted collection.
            async fn collect(tx:&mut Tx<'_>,session:&str,now:i64)->Result<(),Error>{
                let expired=sqlx::query_scalar::<_,String>("UPDATE cognitive_snapshots SET released=1 WHERE id IN (
                    SELECT id FROM cognitive_snapshots WHERE session_id=$1 AND released=0 AND expires_at<=$2
                    ORDER BY expires_at,id LIMIT 16) RETURNING id")
                    .bind(session).bind(now).fetch_all(&mut **tx).await?;
                for id in expired {unpin(tx,session,&id).await?;}
                let Some(digest)=sqlx::query_scalar::<_,String>("SELECT digest FROM cognitive_manifest_gc
                    WHERE session_id=$1 ORDER BY digest LIMIT 1").bind(session).fetch_optional(&mut **tx).await?
                    else{return Ok(())};
                let removed=sqlx::query("DELETE FROM cognitive_manifest_members WHERE digest=$1 AND
                    NOT EXISTS(SELECT 1 FROM cognitive_manifest_pins WHERE digest=$1)
                    AND (collection,ordinal) IN (SELECT collection,ordinal FROM cognitive_manifest_members
                        WHERE digest=$1 ORDER BY collection,ordinal LIMIT 128)")
                    .bind(&digest).execute(&mut **tx).await?.rows_affected();
                if removed<128 {
                    sqlx::query("DELETE FROM cognitive_manifest_gc WHERE session_id=$1 AND digest=$2")
                        .bind(session).bind(&digest).execute(&mut **tx).await?;
                }
                Ok(())
            }
            pub(crate) async fn release(pool:&Pool,scope:&Scope,id:&str)->Result<(),Error>{
                let mut tx=pool.begin_with($begin).await?;
                authority(&mut tx,scope,true).await?;
                serialize(&mut tx,&scope.session_id).await?;
                let changed=sqlx::query("UPDATE cognitive_snapshots SET released=1
                    WHERE context_id=$1 AND session_id=$2 AND principal_id=$3 AND id=$4 AND EXISTS(
                    SELECT 1 FROM session_principal_bindings b WHERE b.session_id=cognitive_snapshots.session_id
                    AND b.principal_id=cognitive_snapshots.principal_id AND b.unbound_at IS NULL AND b.bound_at=cognitive_snapshots.bound_at)")
                    .bind(&scope.context_id).bind(&scope.session_id).bind(&scope.principal_id).bind(id)
                    .execute(&mut *tx).await?;
                if changed.rows_affected()!=1 {return Err("Cognitive snapshot unavailable".into());}
                unpin(&mut tx,&scope.session_id,id).await?;
                collect(&mut tx,&scope.session_id,Utc::now().timestamp_millis()).await?;
                tx.commit().await?;
                Ok(())
            }

            pub(crate) async fn capture(pool:&Pool,prepared:&Prepared)->Result<Snapshot,Error>{
                let input=&prepared.capture;
                let scope=&input.scope;
                let key=input.key()?;
                let request_hash=hash(b"snapshot-request-v1",input)?;
                let mut tx=pool.begin_with($begin).await?;
                let (agent_id,bound_at,head,ast_revision)=authority(&mut tx,scope,true).await?;
                if let Some(existing)=authorized(&mut tx,scope,&key,Some(&request_hash)).await? {
                    tx.commit().await?;
                    return Ok(existing)
                }
                if head!=prepared.head || head.revision!=input.expected_mind_version {
                    return Err("VIEW_CHANGED".into());
                }
                let now=Utc::now();
                serialize(&mut tx,&scope.session_id).await?;
                collect(&mut tx,&scope.session_id,now.timestamp_millis()).await?;
                let count=sqlx::query_scalar::<_,i64>("SELECT COUNT(*) FROM (SELECT id FROM cognitive_snapshots
                  WHERE session_id=$1 AND released=0 AND expires_at>$2 ORDER BY expires_at,id LIMIT $3) AS handles")
                    .bind(&scope.session_id).bind(now.timestamp_millis()).bind(MAX_OPEN_PER_SESSION)
                    .fetch_one(&mut *tx).await?;
                if count>=MAX_OPEN_PER_SESSION {return Err("Too many retained cognitive snapshots".into());}
                let remaining=MAX_MEMBERS.checked_sub(prepared.frames.len()+prepared.relations.len())
                    .ok_or("Cognitive snapshot exceeds member budget")?;
                let mut query=sqlx::query($inbox)
                    .bind(&scope.context_id).bind(&scope.session_id)
                    .bind(i64::try_from(input.through)?)
                    .bind(remaining as i64+1);
                if $bind_visibility {
                    query=query.bind(input.event_visibility.as_deref().ok_or("Missing transactional visibility boundary")?);
                } else if input.event_visibility.is_some() {
                    return Err("Unexpected transaction snapshot".into());
                }
                let rows=query.bind(input.invoking_event.as_deref()).fetch_all(&mut *tx).await?;
                if rows.len()>remaining {return Err("Cognitive snapshot exceeds member budget".into());}
                let mut missing=Vec::new();
                for row in &rows {
                    if row.try_get::<i32,_>("valid")?!=1{return Err("VIEW_CHANGED".into())}
                    if row.try_get::<Option<String>,_>("content_digest")?.is_none(){
                        missing.push(row.try_get::<String,_>("event_id")?);
                    }
                }
                let mut digests=observation_versions(&mut tx,scope,&missing).await?;
                let mut inbox=Vec::with_capacity(rows.len());
                let mut previous=0;
                for row in rows {
                    let id:String=row.try_get("event_id")?;
                    let sequence=u64::try_from(row.try_get::<i64,_>("event_sequence")?)?;
                    if row.try_get::<i32,_>("valid")?!=1 || sequence<=previous {
                        return Err("VIEW_CHANGED".into());
                    }
                    previous=sequence;
                    let content_digest=row.try_get::<Option<String>,_>("content_digest")?.or_else(||digests.remove(&id)).ok_or("Snapshot observation version missing")?;
                    inbox.push(Member::Observation{protected:prepared.protected.contains(&id),id,sequence,content_digest});
                }
                let digest=manifest_key(&head,&scope.session_id,&prepared.frames,&prepared.relations,&inbox)?;

                let snapshot=Snapshot {
                    owner:scope.clone(),agent_id,bound_at,ast_revision,head,
                    receipt:Receipt{ snapshot_id:random_handle()?,mind_version:input.expected_mind_version,
                        event_watermark:input.through,manifest_digest:digest.clone(),
                        expires_at:now+chrono::Duration::hours(HANDLE_LIFETIME_HOURS)},
                    visibility_fingerprint:input.visibility_fingerprint.clone(),
                    counts:[prepared.frames.len(),prepared.relations.len(),inbox.len()],
                };
                let shared=sqlx::query_scalar::<_,String>("SELECT owner FROM cognitive_manifest_pins
                    WHERE digest=$1 ORDER BY owner LIMIT 1").bind(&digest).fetch_optional(&mut *tx).await?;
                if shared.is_none() {
                    let mut budget=MAX_METADATA_BYTES;
                    // Stored once alongside the manifest. A source ID outside
                    // this Session's authority never enters the audit index.
                    let eligible=prepared.frames.iter().chain(inbox.iter()).map(identity).collect::<std::collections::HashSet<_>>();
                    let sources=prepared.sources.iter().filter(|s|matches!(s,Member::Source{source,..} if eligible.contains(source))).cloned().collect::<Vec<_>>();
                    for (kind,members) in [&prepared.frames,&prepared.relations,&inbox,&sources].iter().enumerate() {
                        for (offset,chunk) in members.chunks(64).enumerate(){
                            let mut batch=Vec::with_capacity(chunk.len());
                            for (pos,member) in chunk.iter().enumerate(){
                                let body=serde_json::to_string(member)?;
                                if body.len()>MAX_MEMBER_BYTES {return Err("Snapshot entry exceeds byte budget".into());}
                                budget=budget.checked_sub(body.len()).ok_or("Snapshot directory exceeds byte budget")?;
                                batch.push(((offset*64+pos) as i64,identity(member),body));
                            }

                            let mut q=sqlx::QueryBuilder::<$db>::new("INSERT INTO cognitive_manifest_members
                               (digest,collection,ordinal,identity,descriptor) ");
                            q.push_values(&batch,|mut b,(ordinal,id,body)|{
                                b.push_bind(&digest).push_bind(kind as i64).push_bind(*ordinal).push_bind(id).push_bind(body);
                            });
                            q.push(" ON CONFLICT(digest,collection,ordinal) DO NOTHING");
                            q.build().execute(&mut *tx).await?;
                        }
                    }
                }
                sqlx::query("INSERT INTO cognitive_snapshots
                  (id,context_id,session_id,principal_id,agent_id,bound_at,command_key,request_hash,digest,receipt,expires_at)
                  VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)")
                    .bind(&snapshot.receipt.snapshot_id).bind(&scope.context_id).bind(&scope.session_id)
                    .bind(&scope.principal_id).bind(&snapshot.agent_id).bind(&snapshot.bound_at)
                    .bind(&key).bind(&request_hash).bind(&digest).bind(serde_json::to_string(&snapshot)?)
                    .bind(snapshot.receipt.expires_at.timestamp_millis()).execute(&mut *tx).await?;
                sqlx::query("INSERT INTO cognitive_manifest_pins(owner,digest) VALUES($1,$2)")
                    .bind(&snapshot.receipt.snapshot_id).bind(&digest).execute(&mut *tx).await?;
                tx.commit().await?;
                Ok(snapshot)
            }
        }
    }
}
backend!(
    sqlite,
    sqlx::Sqlite,
    SQLITE_INBOX,
    "",
    "BEGIN IMMEDIATE",
    false
);
backend!(
    postgres,
    sqlx::Postgres,
    PG_INBOX,
    " FOR UPDATE OF s FOR SHARE OF c,b,h,a,d",
    "BEGIN ISOLATION LEVEL REPEATABLE READ",
    true
);
