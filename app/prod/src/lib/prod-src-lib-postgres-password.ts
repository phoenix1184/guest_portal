import { readFile } from "node:fs/promises";

export function readPostgresPasswordFromFile(
  filePath: string
): () => Promise<string> {
  return async () => {
    const password = (await readFile(filePath, "utf8")).trim();

    if (!password) {
      throw new Error(
        `PostgreSQL password file is empty: ${filePath}`
      );
    }

    return password;
  };
}