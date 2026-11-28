use reqwest::blocking::{Client, Response as UpstreamResponse};
use reqwest::header::{HeaderMap, HeaderName, HeaderValue, SET_COOKIE};
use serde::{Deserialize, Serialize};
use std::env;
use std::error::Error;
use std::fs;
use std::io::{self, Read};
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;
use tauri::webview::WebviewWindowBuilder;
use tauri::{AppHandle, Manager, WebviewUrl};
use tauri_plugin_updater::UpdaterExt;
use tiny_http::{Header, Request, Response, Server, StatusCode};
use url::Url;

const MAX_REQUEST_SIZE: usize = 2 * 1024 * 1024;
#[derive(Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct DesktopConfig {
    server_origin: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct UpdateInstallStatus {
    state: String,
    downloaded_bytes: u64,
    content_length: Option<u64>,
    error: Option<String>,
}

impl Default for UpdateInstallStatus {
    fn default() -> Self {
        Self {
            state: "idle".to_owned(),
            downloaded_bytes: 0,
            content_length: None,
            error: None,
        }
    }
}

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_updater::Builder::new().build())
        .setup(|app| {
            let config_path = app.path().app_config_dir()?.join("desktop-config.json");
            let app_handle = app.handle().clone();
            let install_status = Arc::new(Mutex::new(UpdateInstallStatus::default()));
            let local_origin = start_local_server(
                app_handle.clone(),
                config_path.clone(),
                install_status,
            )?;
            let server_origin = read_configuration(&config_path)?.server_origin;
            let first_page = if server_origin.is_empty() {
                "setup.html"
            } else {
                "index.html"
            };
            let start_url = format!("{local_origin}/{first_page}");

            WebviewWindowBuilder::new(
                app,
                "main",
                WebviewUrl::External(Url::parse(&start_url)?),
            )
            .title("EGIRLZ Community")
            .inner_size(1440.0, 920.0)
            .min_inner_size(900.0, 640.0)
            .build()?;

            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("failed to run EGIRLZ Community");
}

fn start_local_server(
    app: AppHandle,
    config_path: PathBuf,
    install_status: Arc<Mutex<UpdateInstallStatus>>,
) -> Result<String, Box<dyn Error>> {
    let listener = TcpListener::bind("127.0.0.1:0")?;
    let address = listener.local_addr()?;
    let server = Server::from_listener(listener, None)
        .map_err(|error| io::Error::other(error.to_string()))?;
    let local_origin = format!("http://{address}");
    let client = Client::builder()
        .timeout(Duration::from_secs(60))
        .redirect(reqwest::redirect::Policy::none())
        .build()?;
    let thread_origin = local_origin.clone();

    thread::spawn(move || {
        for request in server.incoming_requests() {
            let app = app.clone();
            let config_path = config_path.clone();
            let local_origin = thread_origin.clone();
            let client = client.clone();
            let install_status = install_status.clone();
            thread::spawn(move || {
                if let Err(error) =
                    handle_request(
                        request,
                        &app,
                        &config_path,
                        &local_origin,
                        &client,
                        &install_status,
                    )
                {
                    eprintln!("Desktop request failed: {error}");
                }
            });
        }
    });

    Ok(local_origin)
}

fn handle_request(
    mut request: Request,
    app: &AppHandle,
    config_path: &Path,
    local_origin: &str,
    client: &Client,
    install_status: &Arc<Mutex<UpdateInstallStatus>>,
) -> Result<(), Box<dyn Error>> {
    let request_url = Url::parse(&format!("http://127.0.0.1{}", request.url()))?;
    let path = request_url.path().to_owned();
    let method = request.method().as_str().to_owned();

    if path == "/desktop/config" && method == "GET" {
        let config = read_configuration(config_path)?;
        return respond_json(request, 200, &config);
    }

    if path == "/desktop/config" && method == "POST" {
        if !has_local_origin(&request, local_origin) {
            return respond_json(request, 403, &serde_json::json!({"error": "Запрос отклонён."}));
        }
        let body = match read_request_body(&mut request) {
            Ok(body) => body,
            Err(error) if error.kind() == io::ErrorKind::InvalidData => {
                return respond_json(
                    request,
                    413,
                    &serde_json::json!({"error": "Слишком большой запрос."}),
                )
            }
            Err(error) => return Err(error.into()),
        };
        let config: DesktopConfig = match serde_json::from_slice(&body) {
            Ok(config) => config,
            Err(_) => {
                return respond_json(
                    request,
                    400,
                    &serde_json::json!({"error": "Укажите корректный HTTPS-адрес сервера."}),
                )
            }
        };
        let Some(server_origin) = validate_server_origin(&config.server_origin) else {
            return respond_json(
                request,
                400,
                &serde_json::json!({"error": "Укажите корректный HTTPS-адрес сервера."}),
            );
        };
        let config = DesktopConfig { server_origin };
        write_configuration(config_path, &config)?;
        return respond_json(request, 200, &config);
    }

    if path == "/desktop/update" && method == "GET" {
        return respond_update_status(request, app);
    }

    if path == "/desktop/update/install" && method == "POST" {
        if !has_local_origin(&request, local_origin) {
            return respond_json(request, 403, &serde_json::json!({"error": "Запрос отклонён."}));
        }
        {
            let mut status = install_status
                .lock()
                .map_err(|_| io::Error::other("update status lock is unavailable"))?;
            if status.state == "downloading" || status.state == "installing" {
                return respond_json(
                    request,
                    409,
                    &serde_json::json!({"error": "Обновление уже устанавливается."}),
                );
            }
            *status = UpdateInstallStatus {
                state: "downloading".to_owned(),
                ..UpdateInstallStatus::default()
            };
        }
        let app = app.clone();
        let install_status = install_status.clone();
        thread::spawn(move || {
            if let Err(error) = install_available_update(app, install_status.clone()) {
                eprintln!("Could not install desktop update: {error}");
                if let Ok(mut status) = install_status.lock() {
                    status.state = "failed".to_owned();
                    status.error = Some(error.to_string());
                }
            }
        });
        return respond_json(
            request,
            202,
            &serde_json::json!({"message": "Обновление запускается."}),
        );
    }

    if path == "/desktop/update/install-status" && method == "GET" {
        let status = install_status
            .lock()
            .map_err(|_| io::Error::other("update status lock is unavailable"))?
            .clone();
        return respond_json(request, 200, &status);
    }

    if path == "/desktop/open-external" && method == "POST" {
        if !has_local_origin(&request, local_origin) {
            return respond_json(request, 403, &serde_json::json!({"error": "Запрос отклонён."}));
        }
        let body = read_request_body(&mut request)?;
        let payload: serde_json::Value = serde_json::from_slice(&body)?;
        let Some(target) = payload.get("url").and_then(serde_json::Value::as_str) else {
            return respond_json(
                request,
                400,
                &serde_json::json!({"error": "Не указана ссылка."}),
            );
        };
        let target = Url::parse(target)?;
        if !matches!(target.scheme(), "http" | "https")
            || !target.username().is_empty()
            || target.password().is_some()
        {
            return respond_json(
                request,
                400,
                &serde_json::json!({"error": "Разрешены только HTTP- и HTTPS-ссылки."}),
            );
        }
        open::that(target.as_str())?;
        return respond_json(request, 200, &serde_json::json!({"opened": true}));
    }

    if path.starts_with("/api/") || path.starts_with("/uploads/") {
        return proxy_request(request, config_path, &request_url, client);
    }

    if method != "GET" && method != "HEAD" {
        return respond(
            request,
            405,
            "text/plain; charset=utf-8",
            b"Method not allowed".to_vec(),
        );
    }

    serve_asset(request, app, &path, method == "HEAD")
}

fn has_local_origin(request: &Request, local_origin: &str) -> bool {
    request
        .headers()
        .iter()
        .find(|header| header.field.as_str().as_str().eq_ignore_ascii_case("origin"))
        .map(|header| header.value.as_str())
        == Some(local_origin)
}

fn read_configuration(path: &Path) -> Result<DesktopConfig, Box<dyn Error>> {
    let path = if path.exists() {
        path.to_owned()
    } else if let Some(app_data) = env::var_os("APPDATA") {
        let legacy_path = PathBuf::from(app_data)
            .join("egirlz-community")
            .join("desktop-config.json");
        if legacy_path.exists() {
            legacy_path
        } else {
            return Ok(DesktopConfig::default());
        }
    } else {
        return Ok(DesktopConfig::default());
    };

    let contents = fs::read(path)?;
    Ok(serde_json::from_slice(&contents)?)
}

fn write_configuration(path: &Path, config: &DesktopConfig) -> Result<(), Box<dyn Error>> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    fs::write(path, serde_json::to_vec_pretty(config)?)?;
    Ok(())
}

fn validate_server_origin(input: &str) -> Option<String> {
    if input.len() > 300 {
        return None;
    }
    let url = Url::parse(input).ok()?;
    if url.scheme() != "https"
        && !(url.scheme() == "http" && matches!(url.host_str(), Some("localhost" | "127.0.0.1")))
    {
        return None;
    }
    if !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return None;
    }
    Some(url.origin().ascii_serialization())
}

fn read_request_body(request: &mut Request) -> io::Result<Vec<u8>> {
    let mut body = Vec::new();
    request
        .as_reader()
        .take((MAX_REQUEST_SIZE + 1) as u64)
        .read_to_end(&mut body)?;
    if body.len() > MAX_REQUEST_SIZE {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "request body is too large",
        ));
    }
    Ok(body)
}

fn proxy_request(
    mut request: Request,
    config_path: &Path,
    request_url: &Url,
    client: &Client,
) -> Result<(), Box<dyn Error>> {
    let config = read_configuration(config_path)?;
    if config.server_origin.is_empty() {
        return respond_json(
            request,
            503,
            &serde_json::json!({"error": "Сначала укажите адрес сервера в настройках подключения."}),
        );
    }

    let mut upstream_url = Url::parse(&config.server_origin)?;
    upstream_url.set_path(request_url.path());
    upstream_url.set_query(request_url.query());

    let method = reqwest::Method::from_bytes(request.method().as_str().as_bytes())?;
    let mut headers = HeaderMap::new();
    for header in request.headers() {
        let name = header.field.as_str();
        if matches!(
            name.to_ascii_lowercase().as_str(),
            "host"
                | "connection"
                | "content-length"
                | "origin"
                | "referer"
                | "accept-encoding"
                | "bypass-tunnel-reminder"
        ) {
            continue;
        }
        let name = HeaderName::from_bytes(name.as_bytes())?;
        let value = HeaderValue::from_str(header.value.as_str())?;
        headers.append(name, value);
    }
    headers.insert(
        reqwest::header::ORIGIN,
        HeaderValue::from_str(&config.server_origin)?,
    );
    headers.insert(
        reqwest::header::REFERER,
        HeaderValue::from_str(&format!("{}/", config.server_origin))?,
    );
    headers.insert(
        HeaderName::from_static("bypass-tunnel-reminder"),
        HeaderValue::from_static("1"),
    );

    let mut upstream_request = client
        .request(method.clone(), upstream_url)
        .headers(headers);
    if method != reqwest::Method::GET && method != reqwest::Method::HEAD {
        let body = match read_request_body(&mut request) {
            Ok(body) => body,
            Err(error) if error.kind() == io::ErrorKind::InvalidData => {
                return respond_json(
                    request,
                    413,
                    &serde_json::json!({"error": "Размер запроса слишком большой."}),
                )
            }
            Err(error) => return Err(error.into()),
        };
        upstream_request = upstream_request.body(body);
    }

    match upstream_request.send() {
        Ok(upstream_response) => send_upstream_response(request, upstream_response, &method),
        Err(error) => {
            eprintln!("Desktop server connection failed: {error}");
            respond_json(
                request,
                502,
                &serde_json::json!({"error": "Не удалось подключиться к серверу. Проверьте адрес и интернет-соединение."}),
            )
        }
    }
}

fn send_upstream_response(
    request: Request,
    response: UpstreamResponse,
    method: &reqwest::Method,
) -> Result<(), Box<dyn Error>> {
    let status = response.status().as_u16();
    let mut response_headers = Vec::new();
    for name in ["content-type", "cache-control", "etag", "last-modified"] {
        if let Some(value) = response.headers().get(name) {
            response_headers.push(response_header(name, value.as_bytes())?);
        }
    }
    for value in response.headers().get_all(SET_COOKIE).iter() {
        response_headers.push(response_header("set-cookie", value.as_bytes())?);
    }
    let body = if *method == reqwest::Method::HEAD || status == 204 || status == 304 {
        Vec::new()
    } else {
        response.bytes()?.to_vec()
    };
    request.respond(Response::new(
        StatusCode(status),
        response_headers,
        body.as_slice(),
        Some(body.len()),
        None,
    ))?;
    Ok(())
}

fn respond_update_status(request: Request, app: &AppHandle) -> Result<(), Box<dyn Error>> {
    let result = tauri::async_runtime::block_on(async { app.updater()?.check().await });
    match result {
        Ok(Some(update)) => respond_json(
            request,
            200,
            &serde_json::json!({
                "available": true,
                "version": update.version,
                "notes": update.body
            }),
        ),
        Ok(None) => respond_json(request, 200, &serde_json::json!({"available": false})),
        Err(error) => {
            eprintln!("Desktop update check failed: {error}");
            respond_json(
                request,
                502,
                &serde_json::json!({"error": "Не удалось проверить обновления."}),
            )
        }
    }
}

fn install_available_update(
    app: AppHandle,
    status: Arc<Mutex<UpdateInstallStatus>>,
) -> Result<(), Box<dyn Error>> {
    tauri::async_runtime::block_on(async move {
        let updater = app.updater()?;
        let update = updater
            .check()
            .await?
            .ok_or_else(|| io::Error::other("Обновление больше недоступно."))?;
        let download_status = status.clone();
        let install_status = status.clone();
        update
            .download_and_install(
                move |chunk, content_length| {
                    if let Ok(mut status) = download_status.lock() {
                        status.downloaded_bytes += chunk as u64;
                        status.content_length = content_length;
                    }
                },
                move || {
                    if let Ok(mut status) = install_status.lock() {
                        status.state = "installing".to_owned();
                    }
                },
            )
            .await?;
        if let Ok(mut status) = status.lock() {
            status.state = "restarting".to_owned();
        }
        app.restart();
        Ok::<(), Box<dyn Error>>(())
    })?;
    Ok(())
}

fn serve_asset(
    request: Request,
    app: &AppHandle,
    path: &str,
    head_only: bool,
) -> Result<(), Box<dyn Error>> {
    let asset_path = if path == "/" {
        "index.html"
    } else if matches!(path, "/index.html" | "/auth.html" | "/admin.html" | "/setup.html") {
        &path[1..]
    } else if let Some(image_number) = path
        .strip_prefix("/image")
        .and_then(|value| value.strip_suffix(".jpg"))
        .and_then(|value| value.parse::<u8>().ok())
        .filter(|number| (1..=25).contains(number))
    {
        return serve_asset_file(request, app, &format!("image{image_number}.jpg"), head_only);
    } else if path == "/updater.js" {
        "updater.js"
    } else {
        return respond(request, 404, "text/plain; charset=utf-8", b"Not found".to_vec());
    };
    serve_asset_file(request, app, asset_path, head_only)
}

fn serve_asset_file(
    request: Request,
    app: &AppHandle,
    asset_path: &str,
    head_only: bool,
) -> Result<(), Box<dyn Error>> {
    let Some(asset) = app.asset_resolver().get(asset_path.to_owned()) else {
        return respond(request, 404, "text/plain; charset=utf-8", b"Not found".to_vec());
    };
    let mut body = asset.bytes;
    let mime_type = asset.mime_type;
    if mime_type.starts_with("text/html") {
        let html = String::from_utf8(body)?;
        let html = html.replace("</body>", "<script src=\"/updater.js\"></script></body>");
        body = html.into_bytes();
    }
    let content_length = body.len();
    let response_body = if head_only { Vec::new() } else { body };
    let response = Response::new(
        StatusCode(200),
        vec![
            response_header("Content-Type", mime_type.as_bytes())?,
            response_header(
                "Cache-Control",
                if asset_path.ends_with(".html") || asset_path == "index.html" {
                    b"no-store"
                } else {
                    b"public, max-age=86400"
                },
            )?,
            response_header("X-Content-Type-Options", b"nosniff")?,
        ],
        response_body.as_slice(),
        Some(content_length),
        None,
    );
    request.respond(response)?;
    Ok(())
}

fn respond_json<T: Serialize>(
    request: Request,
    status: u16,
    value: &T,
) -> Result<(), Box<dyn Error>> {
    respond(
        request,
        status,
        "application/json; charset=utf-8",
        serde_json::to_vec(value)?,
    )
}

fn response_header(name: &str, value: &[u8]) -> io::Result<Header> {
    Header::from_bytes(name.as_bytes(), value)
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "invalid response header"))
}

fn respond(
    request: Request,
    status: u16,
    content_type: &str,
    body: Vec<u8>,
) -> Result<(), Box<dyn Error>> {
    let response = Response::from_data(body)
        .with_status_code(StatusCode(status))
        .with_header(response_header("Content-Type", content_type.as_bytes())?)
        .with_header(response_header("Cache-Control", b"no-store")?)
        .with_header(response_header("X-Content-Type-Options", b"nosniff")?);
    request.respond(response)?;
    Ok(())
}
