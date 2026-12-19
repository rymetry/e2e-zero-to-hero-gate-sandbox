import { execFileSync } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import { delimiter, join } from 'node:path';

const MAX_BUFFER_BYTES = 64 * 1024 * 1024;
const RUBY_SAFE_LOAD_SCRIPT = 'puts JSON.generate(YAML.safe_load(STDIN.read))';
const PYTHON_SAFE_LOAD_SCRIPT = [
  'import sys, json, yaml',
  'class NoAliasSafeLoader(yaml.SafeLoader):',
  '  def compose_node(self, parent, index):',
  '    if isinstance(self.peek_event(), yaml.AliasEvent):',
  '      raise yaml.constructor.ConstructorError(None, None, "YAML aliases are not allowed")',
  '    return super().compose_node(parent, index)',
  'print(json.dumps(yaml.load(sys.stdin, Loader=NoAliasSafeLoader)))',
].join('\n');

/** @param {string} commandName */
function resolveExecutable(commandName) {
  const pathEnv = process.env.PATH ?? '';
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, commandName);
    try {
      accessSync(candidate, constants.X_OK);
      if (statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      // 権限のない PATH 要素や未存在ディレクトリをスキップして次の候補を探す。
    }
  }
  return commandName;
}

/** @param {unknown} error */
function describeExecError(error) {
  if (error && typeof error === 'object') {
    const stderr =
      'stderr' in error && typeof error.stderr === 'string'
        ? error.stderr.trim()
        : '';
    if (stderr.length > 0) return stderr;
    if ('message' in error && typeof error.message === 'string') {
      return error.message;
    }
  }
  return String(error);
}

/** @param {unknown} error */
function isNotFoundError(error) {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'ENOENT'
  );
}

/**
 * 標準の YAML パーサ（ruby `YAML.safe_load`、ruby 不在時のみ python3 `SafeLoader`）で安全に YAML を解析する。
 * @param {string} yamlText
 * @returns {unknown}
 */
export function parseYamlSafe(yamlText) {
  if (typeof yamlText !== 'string') {
    throw new TypeError('YAML 入力は文字列で指定してください');
  }

  let stdout = '';
  try {
    stdout = execFileSync(
      resolveExecutable('ruby'),
      ['-ryaml', '-rjson', '-e', RUBY_SAFE_LOAD_SCRIPT],
      {
        input: yamlText,
        encoding: 'utf8',
        maxBuffer: MAX_BUFFER_BYTES,
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );
  } catch (rubyError) {
    if (!isNotFoundError(rubyError)) {
      throw new Error(
        `ruby YAML.safe_load で YAML の解析に失敗しました: ${describeExecError(rubyError)}`,
      );
    }
    try {
      stdout = execFileSync(
        resolveExecutable('python3'),
        ['-c', PYTHON_SAFE_LOAD_SCRIPT],
        {
          input: yamlText,
          encoding: 'utf8',
          maxBuffer: MAX_BUFFER_BYTES,
          stdio: ['pipe', 'pipe', 'pipe'],
        },
      );
    } catch (pythonError) {
      throw new Error(
        `python3 YAML safe_load で YAML の解析に失敗しました: ${describeExecError(pythonError)}`,
      );
    }
  }

  try {
    return JSON.parse(stdout);
  } catch (parseError) {
    throw new Error(
      `YAML パーサの JSON 出力を解釈できませんでした: ${describeExecError(parseError)}`,
    );
  }
}
