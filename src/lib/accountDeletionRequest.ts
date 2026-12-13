import { cloudDeleteForAuthGeneration } from "../services/cloudApi";

export async function deleteAccount(authGeneration: number): Promise<void> {
  await cloudDeleteForAuthGeneration("/api/auth/delete-account", undefined, authGeneration);
}
