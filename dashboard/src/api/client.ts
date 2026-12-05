export interface DashboardApiErrorBody {
  error?: string | { message?: string }
  message?: string
}

export class DashboardApiError extends Error {
  public readonly status: number
  public readonly path: string

  constructor(status: number, path: string, message: string) {
    super(message)
    this.name = 'DashboardApiError'
    this.status = status
    this.path = path
  }
}

export interface DashboardApiClientOptions {
  baseUrl: string
  token?: string
  fetchImpl?: typeof fetch
}

export type DashboardUnauthorizedHandler = (error: DashboardApiError) => void

/**
 * The one transport used by Dashboard queries and commands. Domain models are
 * supplied by callers while this class owns URL, authentication and error
 * semantics; views must never create ad-hoc authorization rules.
 */
export class DashboardApiClient {
  private readonly baseUrl: string
  private readonly fetchImpl: typeof fetch
  private token?: string
  private unauthorizedHandler?: DashboardUnauthorizedHandler

  constructor(options: DashboardApiClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/$/, '')
    this.token = options.token?.trim() || undefined
    const fetchImpl = options.fetchImpl ?? globalThis.fetch
    // Browser fetch is a host function. Calling a stored reference as
    // `this.fetchImpl(...)` would otherwise bind DashboardApiClient as its
    // receiver and Safari/WebKit rejects that with "Illegal invocation".
    this.fetchImpl = (input, init) => fetchImpl(input, init)
  }

  currentToken(): string | undefined {
    return this.token
  }

  setToken(token: string | undefined): void {
    this.token = token?.trim() || undefined
  }

  setUnauthorizedHandler(handler: DashboardUnauthorizedHandler | undefined): void {
    this.unauthorizedHandler = handler
  }

  headers(json = false): Record<string, string> {
    const headers: Record<string, string> = {}
    if (this.token) headers.Authorization = `Bearer ${this.token}`
    if (json) headers['Content-Type'] = 'application/json'
    return headers
  }

  async response(path: string, init: RequestInit = {}): Promise<Response> {
    const json = init.body !== undefined
    return this.fetchImpl(`${this.baseUrl}${path}`, {
      ...init,
      headers: {
        ...this.headers(json),
        ...(init.headers ?? {}),
      },
    })
  }

  async get<T>(path: string, options: Pick<RequestInit, "signal"> = {}): Promise<T> {
    return this.readJson<T>(path, await this.response(path, options))
  }

  async tryGet<T>(path: string): Promise<T | undefined> {
    const response = await this.response(path)
    if (!response.ok) {
      if (response.status === 401) throw await this.errorFromResponse(path, response)
      return undefined
    }
    return response.json() as Promise<T>
  }

  async command<T>(path: string, method: 'POST' | 'PUT' | 'PATCH' | 'DELETE', body?: unknown, options: Pick<RequestInit,"signal"> = {}): Promise<T> {
    const response = await this.response(path, {
      ...options,
      method,
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    return this.readJson<T>(path, response, true)
  }

  async issueAuthTicket(
    purpose: 'ws' | 'resource' = 'ws',
    options: Pick<RequestInit, 'signal'> = {},
  ): Promise<string | undefined> {
    if (!this.token) return undefined
    const result = await this.command<{ ticket: string }>(
      '/api/auth/ticket',
      'POST',
      { purpose },
      options,
    )
    return result?.ticket || undefined
  }

  async upload<T>(path: string, body: BodyInit, offset: number): Promise<T> {
    const response = await this.response(path, {
      method: 'PUT',
      body,
      headers: {
        'Content-Type': 'application/octet-stream',
        'X-Morphz-Upload-Offset': String(offset),
      },
    })
    return this.readJson<T>(path, response)
  }

  private async readJson<T>(path: string, response: Response, allowEmpty = false): Promise<T> {
    if (response.ok) {
      if (allowEmpty && (response.status === 204 || response.headers.get('content-length') === '0')) {
        return undefined as T
      }
      const text = await response.text()
      if (allowEmpty && !text.trim()) return undefined as T
      return JSON.parse(text) as T
    }
    throw await this.errorFromResponse(path, response)
  }

  private async errorFromResponse(path: string, response: Response): Promise<DashboardApiError> {
    let detail = `HTTP ${response.status}`
    try {
      const body = await response.json() as DashboardApiErrorBody
      detail = typeof body.error === 'string'
        ? body.error
        : body.error?.message ?? body.message ?? detail
    } catch {
      // Some gateways return an empty or HTML error response.
    }
    const error = new DashboardApiError(response.status, path, detail)
    if (response.status === 401) this.unauthorizedHandler?.(error)
    return error
  }
}
