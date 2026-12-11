import type {AIbitat} from '..'

export type FlooSandboxOptions = {
  /**
   * Floo API key.
   * @default process.env.FLOO_KEY || process.env.FLOO_API_KEY
   */
  apiKey?: string
  /**
   * Floo API base URL.
   * @default process.env.FLOO_API_URL || 'https://api.getfloo.com'
   */
  apiUrl?: string
  /**
   * Org the sandbox acts in. Only needed for a person's key that can act
   * in more than one org; an org key acts in its own org.
   * @default process.env.FLOO_ORG_ID
   */
  orgId?: string
  /**
   * Name of the Floo app sandboxes are created under.
   * @default 'aibitat'
   */
  appName?: string
  /**
   * Dockerfile describing the sandbox image.
   * @default 'FROM python:3.12-slim\n'
   */
  dockerfile?: string
  /**
   * How long a sandbox may live, in seconds.
   * @default 300
   */
  timeoutSeconds?: number
}

type Answer = {
  fields: Record<string, any>
  payload: Uint8Array
}

/**
 * One call to the Floo sandbox API, in the same shape the official
 * `floo-sandbox` Python SDK uses: a POST to `/v1/sandbox/<call>` whose
 * body is one line of JSON arguments, then any payload bytes. The answer
 * comes back in the same shape.
 */
async function call(
  options: Required<Pick<FlooSandboxOptions, 'apiKey' | 'apiUrl'>> &
    Pick<FlooSandboxOptions, 'orgId'>,
  name: string,
  args: Record<string, unknown>,
  payload: Uint8Array = new Uint8Array(),
): Promise<Answer> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${options.apiKey}`,
    'Content-Type': 'application/octet-stream',
    // The sandbox wire version this client speaks, as the Python SDK sends.
    'Floo-Sandbox-Wire': '1',
  }
  if (options.orgId) {
    headers['X-Floo-Org-Id'] = options.orgId
  }

  const head = new TextEncoder().encode(`${JSON.stringify(args)}\n`)
  const body = new Uint8Array(head.length + payload.length)
  body.set(head)
  body.set(payload, head.length)

  const response = await fetch(
    `${options.apiUrl.replace(/\/$/, '')}/v1/sandbox/${name}`,
    {method: 'POST', headers, body},
  )
  const bytes = new Uint8Array(await response.arrayBuffer())
  const newline = bytes.indexOf(0x0a)
  if (newline === -1) {
    throw new Error(
      `Floo sandbox call "${name}" failed with status ${response.status}`,
    )
  }

  const fields = JSON.parse(new TextDecoder().decode(bytes.slice(0, newline)))
  if (fields.error) {
    throw new Error(
      fields.error.message || `Floo sandbox call "${name}" failed`,
    )
  }
  return {fields, payload: bytes.slice(newline + 1)}
}

/** Split an answer's payload into stdout and stderr by its chunk table. */
function collect(answer: Answer, into: {stdout: string; stderr: string}) {
  let start = 0
  for (const [descriptor, size] of answer.fields.chunks ?? []) {
    const text = new TextDecoder().decode(
      answer.payload.slice(start, start + size),
    )
    if (descriptor === 1) {
      into.stdout += text
    } else if (descriptor === 2) {
      into.stderr += text
    }
    start += size
  }
  return (answer.fields.chunks ?? []).length
}

/**
 * Run a shell command in a fresh Floo sandbox and return its output.
 * The sandbox is terminated once the command ends.
 *
 * **Requires a FLOO_KEY environment variable** (FLOO_API_KEY, the name
 * the Python SDK uses, is also accepted).
 */
export async function runInFlooSandbox(
  command: string,
  options: FlooSandboxOptions = {},
): Promise<string> {
  const apiKey =
    options.apiKey || process.env.FLOO_KEY || process.env.FLOO_API_KEY
  if (!apiKey) {
    throw new Error(
      'No Floo API key: set FLOO_KEY, or pass `apiKey` to flooSandbox()',
    )
  }
  const client = {
    apiKey,
    apiUrl:
      options.apiUrl || process.env.FLOO_API_URL || 'https://api.getfloo.com',
    orgId: options.orgId || process.env.FLOO_ORG_ID,
  }
  const timeout = options.timeoutSeconds ?? 300
  const dockerfile = options.dockerfile ?? 'FROM python:3.12-slim\n'

  const app = await call(client, 'app', {
    name: options.appName ?? 'aibitat',
    create_if_missing: true,
  })

  // An image is built the first time it is asked for, which can take a
  // while; keep asking until Floo reports it built.
  while (
    !(await call(client, 'image', {dockerfile, seconds: 20})).fields.built
  ) {
    // poll again
  }

  const created = await call(client, 'create', {
    app_id: app.fields.app_id,
    timeout,
    dockerfile,
  })
  const sandboxId = created.fields.sandbox_id

  try {
    const output = {stdout: '', stderr: ''}
    let answer = await call(client, 'run', {
      sandbox_id: sandboxId,
      args: ['sh', '-lc', command],
      workdir: null,
      env: {},
      timeout,
    })
    const processId = answer.fields.process_id
    let taken = (answer.fields.after ?? 0) + collect(answer, output)

    while (!answer.fields.ended) {
      answer = await call(client, 'output', {
        sandbox_id: sandboxId,
        process_id: processId,
        after: taken,
        seconds: 20,
      })
      taken = (answer.fields.after ?? taken) + collect(answer, output)
    }

    const returncode = answer.fields.returncode
    return [
      output.stdout,
      output.stderr ? `stderr:\n${output.stderr}` : '',
      typeof returncode === 'number' ? `exit code: ${returncode}` : '',
    ]
      .filter(Boolean)
      .join('\n')
  } finally {
    await call(client, 'terminate', {sandbox_id: sandboxId}).catch(() => {})
  }
}

/**
 * Floo sandbox plugin. Adds a `floo-sandbox` function that lets agents
 * run shell commands in an isolated Floo sandbox instead of on the
 * machine running the chat.
 *
 * **Requires a FLOO_KEY environment variable.**
 * Get a key at https://getfloo.com and see https://docs.getfloo.com.
 */
export function flooSandbox(options: FlooSandboxOptions = {}) {
  return {
    name: 'floo-sandbox-plugin',
    setup(aibitat) {
      aibitat.function({
        name: 'floo-sandbox',
        description:
          'Runs a shell command in an isolated Floo sandbox and returns its stdout, stderr and exit code. Use it to execute code or verify a result without touching the local machine.',
        parameters: {
          $schema: 'http://json-schema.org/draft-07/schema#',
          type: 'object',
          properties: {
            command: {
              type: 'string',
              description:
                'The shell command to run, e.g. "python3 -c \'print(2 + 2)\'".',
            },
          },
          required: ['command'],
          additionalProperties: false,
        },
        async handler({command}) {
          console.log('🔥 ~ Running command in a Floo sandbox')
          return await runInFlooSandbox(command, options)
        },
      })
    },
  } as AIbitat.Plugin<any>
}
