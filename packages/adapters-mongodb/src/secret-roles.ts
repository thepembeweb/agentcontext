/** Add these storage privileges to independently scoped workload identities.
 * Ordinary IAM, execution and lifecycle metadata permissions are separately deployment-owned. */
export function secretRoles(database: string) {
  const grant = (collection: string,...actions: string[]) => ({ resource: { db: database,collection },actions });
  const metadata = grant("secret_material_metadata","find");
  return {
    orchestration: [grant("workspace_modes","find")],
    administration: [grant("secret_material","insert","find"),metadata],
    action: [grant("secret_material","find")],
    recovery: [metadata],
    cleanup: [grant("secret_material","update")],
    rewrap: [grant("secret_material","find","update")]
  };
}
