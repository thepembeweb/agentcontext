/** Add these storage privileges to independently scoped workload identities.
 * Ordinary IAM, execution and lifecycle metadata permissions are separately deployment-owned. */
export function secretRoles(database: string) {
  const grant = (collection: string,...actions: string[]) => ({ resource: { db: database,collection },actions });
  const metadata = grant("secret_material_metadata","find");
  const config = grant("secret_vault","find"), identity = grant("secret_vault_fence","find");
  const fence = grant("secret_vault_fence","find","update"), registry = grant("schema_control","find");
  const ddlMetadata = grant("","listCollections","listIndexes");
  return {
    orchestration: [grant("workspace_modes","find")],
    administration: [grant("secret_material","insert","find"),metadata,config,fence,registry,ddlMetadata],
    action: [grant("secret_material","find"),config,identity,registry,ddlMetadata],
    recovery: [metadata,identity,registry,ddlMetadata],
    cleanup: [grant("secret_material","update"),identity,registry,ddlMetadata],
    rewrap: [grant("secret_material","find","update"),config,fence,registry,ddlMetadata],
    keyMaintenance: [ddlMetadata,grant("secret_vault","find","insert","update"),grant("secret_vault_fence","find","insert","update"),
      grant("schema_control","find","insert"),grant("secret_material","find"),
      grant("connector_credential_operations","find"),grant("connector_credential_versions","find")]
  };
}
