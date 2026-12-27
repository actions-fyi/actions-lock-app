import type { RepoFiles } from '@actions-fyi/actions-lock';
import type { RepositoryClient } from './github.ts';

interface GitBlob {
  /** Null for a binary file. */
  readonly text: string | null;
  readonly isTruncated: boolean;
}

interface GitObject extends Partial<GitBlob> {
  readonly entries?: readonly {
    readonly name: string;
    readonly type: string;
    readonly object: GitBlob | null;
  }[];
}

interface ObjectResponse {
  readonly repository: { readonly object: GitObject | null };
}

/** GitHub does not return the file whole, because it is large or binary. */
export class UnreadableFileError extends Error {
  override readonly name = 'UnreadableFileError';

  constructor(path: string) {
    super(`${path} is too large or not a text file`);
  }
}

const BLOB = '... on Blob { text isTruncated }';
const OBJECT_QUERY = `query($owner: String!, $repo: String!, $expression: String!) {
  repository(owner: $owner, name: $repo) {
    object(expression: $expression) {
      ${BLOB}
      ... on Tree { entries { name type object { ${BLOB} } } }
    }
  }
}`;

function textOf(path: string, { text, isTruncated }: Partial<GitBlob>): string {
  if (typeof text !== 'string' || isTruncated) {
    throw new UnreadableFileError(path);
  }
  return text;
}

/**
 * The files of one commit, read through the API. A listed directory brings the
 * text of its files along, so that all workflows take one request. A symbolic
 * link reads as the path it holds, and is never followed.
 */
export class CommitFiles implements RepoFiles {
  readonly #client: RepositoryClient;
  readonly #revision: string;
  readonly #directories = new Map<string, Promise<ReadonlyMap<string, GitBlob>>>();
  readonly #texts = new Map<string, Promise<string | undefined>>();

  /** @param revision A commit SHA, or `HEAD` for the default branch. */
  constructor(client: RepositoryClient, revision: string) {
    this.#client = client;
    this.#revision = revision;
  }

  async list(directory: string): Promise<readonly string[]> {
    const files = this.#directories.get(directory) ?? this.#loadDirectory(directory);
    this.#directories.set(directory, files);
    return [...(await files).keys()];
  }

  async read(path: string): Promise<string | undefined> {
    const text = this.#texts.get(path) ?? this.#loadText(path);
    this.#texts.set(path, text);
    return await text;
  }

  async #object(path: string): Promise<GitObject | null> {
    const { repository } = await this.#client.octokit.graphql<ObjectResponse>(OBJECT_QUERY, {
      ...this.#client.repository,
      expression: `${this.#revision}:${path}`,
    });
    return repository.object;
  }

  async #loadDirectory(path: string): Promise<ReadonlyMap<string, GitBlob>> {
    const entries = (await this.#object(path))?.entries ?? [];
    return new Map(
      entries.flatMap(({ name, type, object }) =>
        type === 'blob' && object ? [[name, object]] : [],
      ),
    );
  }

  async #loadText(path: string): Promise<string | undefined> {
    const end = path.lastIndexOf('/');
    const siblings = await this.#directories.get(path.slice(0, Math.max(end, 0)));
    if (siblings) {
      const file = siblings.get(path.slice(end + 1));
      return file && textOf(path, file);
    }
    const object = await this.#object(path);
    // A directory has entries, and is no file.
    return object && !object.entries ? textOf(path, object) : undefined;
  }
}
