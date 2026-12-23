//! The browser starts morphz-edge as a Native Messaging host. Only the host
//! speaks to the extension. Runtime and Edge use the same per-profile socket.
//! No HTTP listener, shell operation, file path or browser-supplied method.
use super::{json, Result, Value};
use crate::computer_use::Work;
use serde_json::from_slice;
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    env, fs,
    io::{self, Read, Write},
    path::{Path, PathBuf},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt},
    sync::mpsc,
    time::timeout,
};
pub(crate) const ORIGINS: &[&str] = &[
    "chrome-extension://pbnclfhggfiijhlpkcjpkkachoaenabd/",
    "chrome-extension://olaolggancmjpfgpelmpjmiampikifhj/",
];
pub(crate) fn is_allowed_origin(arg: &std::ffi::OsStr) -> bool {
    arg.to_str().is_some_and(|s| ORIGINS.contains(&s))
}
const HOST: &str = "ai.morphz.browser";
const FRAME: usize = 900 * 1024;
mod files;
mod platform;

fn root() -> Result<PathBuf> {
    let path = env::var_os("MORPHZ_BROWSER_HOME")
        .map(PathBuf::from)
        .unwrap_or(platform::default_root()?);
    if !path.is_absolute() {
        return Err("invalid browser home".into());
    }
    Ok(path)
}
fn private(path: &Path) -> Result<()> {
    platform::private_dir(path)
}
fn random() -> Result<String> {
    let mut b = [0u8; 16];
    getrandom::fill(&mut b).map_err(|_| "OS randomness unavailable")?;
    b[6] = (b[6] & 15) | 64;
    b[8] = (b[8] & 63) | 128;
    let n = u128::from_be_bytes(b);
    let s = format!("{n:032x}");
    Ok(format!(
        "{}-{}-{}-{}-{}",
        &s[..8],
        &s[8..12],
        &s[12..16],
        &s[16..20],
        &s[20..]
    ))
}
fn id(v: &str) -> Result<&str> {
    if !super::page_id(v) {
        return Err("invalid browser identity".into());
    }
    Ok(v)
}
fn now() -> Result<u64> {
    Ok(SystemTime::now().duration_since(UNIX_EPOCH)?.as_secs())
}
fn write(path: &Path, bytes: &[u8]) -> Result<()> {
    platform::write_atomic(path, bytes, &random()?)
}
fn selected(base: &Path) -> Result<String> {
    let v = fs::read_to_string(base.join("selected"))?;
    Ok(id(&v)?.to_owned())
}
fn grant(base: &Path, profile: &str) -> PathBuf {
    base.join(format!("{profile}.grant"))
}
pub(super) fn connected() -> bool {
    let Ok(base) = root() else { return false };
    let Ok(profile) = selected(&base) else {
        return false;
    };
    grant(&base, &profile).is_file() && platform::endpoint_is_ready(&base, &profile)
}
fn install(base: &Path) -> Result<()> {
    let exe = env::current_exe()?;
    if !exe.is_absolute() || !exe.is_file() {
        return Err("browser host executable path must be an absolute file".into());
    }
    platform::install_manifests(base, &exe, HOST, ORIGINS, &random()?)
}
pub(crate) fn manage(args: &clap::ArgMatches) -> Result<()> {
    let base = root()?;
    private(&base)?;
    let (cmd, sub) = args.subcommand().ok_or("choose a browser action")?;
    match cmd {
        "pair" => {
            install(&base)?;
            let code = random()?.replace("-", "");
            write(
                &base.join("invite"),
                &serde_json::to_vec(&json!({"code":code,"expires":now()?+600}))?,
            )?;
            let label = if cfg!(target_os = "macos") {
                "连接这台 Mac"
            } else {
                "连接这台电脑"
            };
            println!("在需要连接的浏览器配置中打开 Morphz 扩展，选择「{label}」，输入配对码。十分钟内有效，仅限一次。\n{code}");
        }
        "status" => println!(
            "{}",
            json!({"profile":selected(&base).ok(),"connected":connected()})
        ),
        "select" | "forget" => {
            let p = id(sub.get_one::<String>("id").ok_or("missing profile")?)?;
            if cmd == "forget" {
                match fs::remove_file(grant(&base, p)) {
                    Ok(()) => {}
                    Err(err) if err.kind() == io::ErrorKind::NotFound => {}
                    Err(err) => return Err(err.into()),
                }
                if selected(&base).as_deref().ok() == Some(p) {
                    match fs::remove_file(base.join("selected")) {
                        Ok(()) => {}
                        Err(err) if err.kind() == io::ErrorKind::NotFound => {}
                        Err(err) => return Err(err.into()),
                    }
                }
            } else {
                if !grant(&base, p).is_file() {
                    return Err("pair this profile first".into());
                }
                write(&base.join("selected"), p.as_bytes())?;
            }
        }
        _ => return Err("unknown browser command".into()),
    }
    Ok(())
}
fn authenticate(base: &Path, profile: &str, hello: &Value) -> Result<String> {
    let path = grant(base, id(profile)?);
    if let Some(code) = hello["code"].as_str() {
        let _lock = platform::open_host_lock(&base.join("invite.lock"))?;
        let invite = base.join("invite");
        let f = fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(&invite)?;
        f.try_lock()?;
        let identity_ok = platform::file_identity_matches(&invite, &f)?;
        let token: Value = serde_json::from_reader(&f)?;
        // Drop the file handle before removing invite so Windows does not fail with AccessDenied.
        drop(f);
        if code.is_empty()
            || token["code"] != code
            || token["expires"].as_u64().unwrap_or(0) < now()?
            || !identity_ok
        {
            return Err("pairing code invalid or expired".into());
        }
        fs::remove_file(invite)?;
        let secret = random()?;
        write(&path, secret.as_bytes())?;
        write(&base.join("selected"), profile.as_bytes())?;
        Ok(secret)
    } else {
        let key = fs::read_to_string(path)?;
        if hello["proof"] != key || key.is_empty() {
            return Err("pairing revoked".into());
        }
        Ok(key)
    }
}
fn encoded(value: &Value) -> Result<Vec<u8>> {
    let data = serde_json::to_vec(value)?;
    if data.len() > FRAME {
        return Err("native message exceeds control envelope".into());
    }
    let mut v = (data.len() as u32).to_le_bytes().to_vec();
    v.extend(data);
    Ok(v)
}
fn size(n: u32) -> Result<usize> {
    if n == 0 || n as usize > FRAME {
        return Err("invalid native message".into());
    }
    Ok(n as usize)
}
fn read_native(input: &mut impl Read) -> Result<Value> {
    let mut b = [0; 4];
    input.read_exact(&mut b)?;
    let mut v = vec![0; size(u32::from_le_bytes(b))?];
    input.read_exact(&mut v)?;
    Ok(from_slice(&v)?)
}
async fn read<S: AsyncRead + Unpin>(s: &mut S) -> Result<Value> {
    let mut data = vec![0; size(s.read_u32_le().await?)?];
    s.read_exact(&mut data).await?;
    Ok(from_slice(&data)?)
}
async fn write_local<S: AsyncWrite + Unpin>(s: &mut S, v: &Value) -> Result<()> {
    s.write_all(&encoded(v)?).await?;
    Ok(())
}
fn send(v: &Value) -> Result<()> {
    let mut out = io::stdout().lock();
    out.write_all(&encoded(v)?)?;
    out.flush()?;
    Ok(())
}
enum Event {
    Start(String, Value, mpsc::Sender<Value>),
    Part(Value),
    Done(String, bool),
}
async fn client<S: AsyncRead + AsyncWrite + Unpin + Send + 'static>(
    mut stream: S,
    tx: mpsc::Sender<Event>,
    profile: String,
    proof: String,
) -> Result<()> {
    let mut request = timeout(Duration::from_secs(5), read(&mut stream)).await??;
    let base = root()?;
    if request["proof"] != proof
        || fs::read_to_string(grant(&base, &profile))? != proof
        || selected(&base)? != profile
        || request["request"]["task"]["profile"] != profile
    {
        return Err("browser profile or grant changed".into());
    }
    let call = random()?;
    let (out, mut replies) = mpsc::channel(32);
    let msg =
        json!({"id":call,"request":request["request"].take(),"input":request["input"].take()});
    tx.send(Event::Start(call.clone(), msg, out)).await?;
    let result:Result<()>=async {
  loop{
   // A cancelled Runtime drops its socket. Cancel even if Chrome is waiting
   // on the page, without cancelling another tab on this connection.
   let answer=tokio::select!{
     v=replies.recv()=>v.ok_or("browser disconnected")?,
     _=stream.read_u8()=>return Err("browser request cancelled".into()),
   };
   write_local(&mut stream,&answer).await?;
   if answer.get("result").is_some(){return Ok(())}
   let part=timeout(Duration::from_secs(30),read(&mut stream)).await??;
   let response=if answer.get("pull").is_some(){
     json!({"id":call,"part":part["part"].as_str().ok_or("missing data")?,"sent":part["sent"].as_u64().ok_or("missing length")?})
   }else{
     json!({"id":call,"offset":part["offset"].as_u64().ok_or("missing acknowledgement")?})
   };
   tx.send(Event::Part(response)).await?;
  }
 }.await;
    let _ = tx.send(Event::Done(call, result.is_err())).await;
    result
}
pub(crate) async fn host() -> Result<()> {
    platform::prepare_stdio_binary();
    let base = root()?;
    private(&base)?;
    let (inputs, mut rx) = mpsc::channel(8);
    std::thread::spawn(move || {
        let mut stdin = io::stdin().lock();
        while let Ok(v) = read_native(&mut stdin) {
            if inputs.blocking_send(v).is_err() {
                break;
            }
        }
    });
    let first = timeout(Duration::from_secs(15), rx.recv())
        .await?
        .ok_or("browser closed")?;
    let profile = id(first["profile"].as_str().ok_or("missing profile")?)?.to_string();
    let _lock = platform::open_host_lock(&platform::lock_path(&base, &profile))?;
    let proof = authenticate(&base, &profile, &first)?;
    let mut listener = platform::LocalListener::bind(&base, &profile)?;
    send(&json!({"connected":true,"profile":profile,"proof":proof}))?;
    let mut active: HashMap<String, mpsc::Sender<Value>> = HashMap::new();
    let (tx, mut events) = mpsc::channel(32);
    loop {
        tokio::select! {
         input=rx.recv()=>{
          let Some(v)=input else{break};
          if v["unpair"]==true{
            match fs::remove_file(grant(&base,&profile)) {
              Ok(()) => {}
              Err(err) if err.kind() == io::ErrorKind::NotFound => {}
              Err(err) => return Err(err.into()),
            }
            if selected(&base).as_deref().ok()==Some(&profile){let _=fs::remove_file(base.join("selected"));}
            send(&json!({"unpaired":true}))?;
            break;
          }
          if let Some(ch)=v["id"].as_str().and_then(|key|active.get(key)){
            let _=ch.try_send(v);
          }
         }
         incoming=listener.accept()=>{
          let stream = incoming?;
          tokio::spawn(client(stream,tx.clone(),profile.clone(),proof.clone()));
         }
         Some(event)=events.recv()=>match event{
          Event::Start(k,v,ch)=>{active.insert(k,ch);send(&v)?;}
          Event::Part(v)=>send(&v)?,
          Event::Done(k,cancel)=>{
            active.remove(&k);
            if cancel{send(&json!({"id":k,"cancel":true}))?;}
          }
         }
        }
    }
    Ok(())
}
async fn connect(
    base: &Path,
    profile: &str,
    request: Value,
    input: Value,
) -> Result<impl AsyncRead + AsyncWrite + Unpin + Send> {
    let mut peer = platform::connect_local(base, profile).await?;
    let proof = fs::read_to_string(grant(base, profile))?;
    write_local(
        &mut peer,
        &json!({"proof":proof,"request":request,"input":input}),
    )
    .await?;
    Ok(peer)
}

// Operator traffic only, keyed by a successful observation. Never enters
// the Agent command schema, invocation journal or model context.
pub(crate) async fn control(
    work: &Work,
    page: &str,
    command: crate::computer_use::Control,
) -> Result<Value> {
    let base = root()?;
    let profile = selected(&base)?;
    let request = json!({"owner":work.owner,"job":work.job,"task":{"profile":profile},
        "viewer":{"pageId":id(page)?,"command":command}});
    timeout(Duration::from_secs(5), async {
        let mut socket = connect(&base, &profile, request, Value::Null).await?;
        let mut frame = read(&mut socket).await?;
        let data = frame["result"].take();
        if !data.is_object() || data.get("rejected").is_some() || data.get("epoch").is_none() {
            return Err("task tab no longer available to this viewer".into());
        }
        Ok(data)
    })
    .await?
}

pub(super) async fn run(work: Work, mut task: Value, source: Option<PathBuf>) -> Result<String> {
    let base = root()?;
    let profile =
        selected(&base).map_err(|_| "connect this device to the browser extension first")?;
    if task.get("profile").is_some() && task["profile"] != profile {
        return Err("browser profile changed; confirm the selected browser".into());
    }
    task["profile"] = json!(profile);
    let mut transfer = if let Some(path) = source {
        let handle = random()?;
        let file =
            files::Exchange::capture(&base, &path, task["command"]["version"].as_str(), &handle)
                .await?;
        task["command"]["file"] = json!(handle);
        task["command"].as_object_mut().unwrap().remove("version");
        file
    } else {
        files::Exchange::prepare(&base, &work, &task).await?
    };
    let request = json!({"job":work.job,"owner":work.owner,"task":task});
    let mut peer = connect(&base, &profile, request, transfer.input()).await?;
    loop {
        let frame = timeout(Duration::from_secs(45), read(&mut peer))
            .await
            .map_err(|_| "browser acknowledgement missing; observe before continuing")?
            .map_err(|_| "browser disconnected; check page state before continuing")?;
        if let Some(mut result) = frame.get("result").cloned() {
            if !result.is_object() {
                return Err("invalid browser receipt".into());
            }
            if task["command"]["type"] == "upload" && result["dispatched"] == true {
                result["uploaded"] = transfer.uploaded()?;
            }
            if let Some(length) = result.get("collected").and_then(Value::as_u64) {
                result["artifact"] = transfer.finish(length).await?
            }
            result["profile"] = json!(profile);
            let text = serde_json::to_string(&result)?;
            if text.len() > 65000 {
                return Err("browser receipt too large; use a smaller page".into());
            }
            return Ok(text);
        }
        write_local(&mut peer, &transfer.next(frame).await?).await?;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn work() -> Work {
        serde_json::from_value(json!({"job":"job","owner":{"agent":"a","principal":"p","context":"c","thread":"t","session":"s","target":"device"}})).unwrap()
    }
    #[test]
    fn pairing_is_one_time_profile_bound_and_revocable() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path();
        let profile = random().unwrap();
        let invite = |expires: u64| {
            write(
                &path.join("invite"),
                &serde_json::to_vec(&json!({"code":"private","expires":expires})).unwrap(),
            )
            .unwrap()
        };
        let hello = json!({"code":"private"});
        invite(0);
        assert!(authenticate(path, &profile, &hello).is_err());
        invite(now().unwrap() + 60);
        let proof = authenticate(path, &profile, &hello).unwrap();
        assert!(authenticate(path, &profile, &hello).is_err());
        let renew = json!({"proof":proof});
        assert!(authenticate(path, &random().unwrap(), &renew).is_err());
        assert_eq!(authenticate(path, &profile, &renew).unwrap(), proof);
        fs::remove_file(grant(path, &profile)).unwrap();
        assert!(authenticate(path, &profile, &renew).is_err());
        assert!(authenticate(path, "../../unknown", &hello).is_err());
    }
    #[test]
    fn native_message_framing_rejects_invalid_lengths_before_allocating() {
        let msg = json!({"name":"已保存"});
        let out = encoded(&msg).unwrap();
        assert_eq!(read_native(&mut &out[..]).unwrap(), msg);
        assert!(read_native(&mut &out[..out.len() - 1]).is_err());
        assert!(read_native(&mut &u32::MAX.to_le_bytes()[..]).is_err());
    }
    #[tokio::test]
    async fn native_task_files_do_not_cross_owners_or_revisions() {
        use base64::{engine::general_purpose::STANDARD, Engine};
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path();
        let a = work();
        let mut b = a.clone();
        b.owner.target = "another".into();
        let collect = json!({"profile":"p","command":{"type":"collect","name":"report.txt"}});
        let mut out = files::Exchange::prepare(base, &a, &collect).await.unwrap();
        let packet = |offset| json!({"chunk":STANDARD.encode(b"exact"),"offset":offset});
        assert!(out.next(packet(1)).await.is_err());
        assert_eq!(out.next(packet(0)).await.unwrap()["offset"], 5);
        let receipt = out.finish(5).await.unwrap();
        let input = json!({"profile":"p","command":{"type":"upload","file":receipt["file"]}});
        assert!(files::Exchange::prepare(base, &b, &input).await.is_err());
        let mut read = files::Exchange::prepare(base, &a, &input).await.unwrap();
        assert!(read.uploaded().is_err());
        fs::write(receipt["path"].as_str().unwrap(), "other").unwrap();
        assert!(files::Exchange::prepare(base, &a, &input).await.is_err());
        assert_eq!(
            read.next(json!({"pull":0})).await.unwrap()["part"],
            STANDARD.encode(b"exact")
        );
        assert_eq!(read.uploaded().unwrap()["version"], receipt["version"]);
    }
    #[test]
    fn filename_rejects_windows_reserved_and_invalid_names() {
        for bad in [
            "",
            ".",
            "..",
            "a/b",
            "a\\b",
            "c:d",
            "report?.txt",
            "a<b>c",
            "pipe|name",
            "wild*card",
            "quote\"name",
            "trailing.",
            "trailing ",
            "CON",
            "con.txt",
            "PRN",
            "aux.log",
            "NUL.json",
            "COM1",
            "com9.csv",
            "LPT1",
            "lpt9.dat",
        ] {
            assert!(
                files::filename(Some(bad)).is_err(),
                "expected reject: {bad:?}"
            );
        }
        assert_eq!(
            files::filename(Some("report-2026.csv")).unwrap(),
            "report-2026.csv"
        );
        assert_eq!(files::filename(Some("console.txt")).unwrap(), "console.txt");
    }
    #[tokio::test]
    async fn local_ipc_listener_and_client_roundtrip() {
        let dir = tempfile::tempdir().unwrap();
        let base_buf = dir.path().join("browser");
        let base = base_buf.as_path();
        private(base).unwrap();
        let profile = random().unwrap();
        let mut listener = platform::LocalListener::bind(base, &profile).unwrap();
        let server = tokio::spawn(async move {
            let mut stream = listener.accept().await.unwrap();
            let req = read(&mut stream).await.unwrap();
            assert_eq!(req["ping"], "hello");
            write_local(&mut stream, &json!({"pong": true}))
                .await
                .unwrap();
        });
        let mut client = platform::connect_local(base, &profile).await.unwrap();
        write_local(&mut client, &json!({"ping": "hello"}))
            .await
            .unwrap();
        let resp = read(&mut client).await.unwrap();
        assert_eq!(resp["pong"], true);
        server.await.unwrap();
    }
    #[test]
    fn allowed_origins_and_manifest_upgrade_accept_edge_store_and_legacy_ids() {
        use std::ffi::OsStr;
        assert!(is_allowed_origin(OsStr::new(
            "chrome-extension://pbnclfhggfiijhlpkcjpkkachoaenabd/"
        )));
        assert!(is_allowed_origin(OsStr::new(
            "chrome-extension://olaolggancmjpfgpelmpjmiampikifhj/"
        )));
        assert!(!is_allowed_origin(OsStr::new(
            "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/"
        )));

        let dir = tempfile::tempdir().unwrap();
        let dest = dir.path().join("ai.morphz.browser.json");
        let exe = Path::new("/usr/local/bin/morphz-edge");
        let legacy = serde_json::to_vec_pretty(&json!({
            "name": HOST,
            "description": "Morphz browser connection",
            "path": exe,
            "type": "stdio",
            "allowed_origins": ["chrome-extension://pbnclfhggfiijhlpkcjpkkachoaenabd/"],
        }))
        .unwrap();
        fs::write(&dest, &legacy).unwrap();

        let upgraded = platform::manifest_bytes(exe, HOST, ORIGINS).unwrap();
        platform::write_manifest_checked(&dest, &upgraded, HOST, ORIGINS, "tmp1").unwrap();
        let parsed: Value = from_slice(&fs::read(&dest).unwrap()).unwrap();
        assert_eq!(parsed["allowed_origins"], json!(ORIGINS));

        // Refuse to overwrite a manifest owned by an unrelated extension.
        let foreign = serde_json::to_vec_pretty(&json!({
            "name": HOST,
            "description": "Other host",
            "path": exe,
            "type": "stdio",
            "allowed_origins": ["chrome-extension://bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/"],
        }))
        .unwrap();
        fs::write(&dest, &foreign).unwrap();
        assert!(platform::write_manifest_checked(&dest, &upgraded, HOST, ORIGINS, "tmp2").is_err());
    }
}
