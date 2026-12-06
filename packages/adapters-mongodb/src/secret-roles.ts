const acceptanceProvider = new Set(["mongodb","aws-secrets-manager"]);

export function awsAcceptanceRoles(database: string,provider = "mongodb") {
  if (!/^ac_m68e_[a-z0-9_]{1,50}$/u.test(database) || !acceptanceProvider.has(provider))
    throw new Error("Invalid AWS acceptance role scope");
  const grant = (collection: string,...actions: string[]) => ({ resource: { db: database,collection },actions });
  const authority = [
    ...["iam_sessions","iam_accounts","iam_credentials","iam_workspaces","iam_memberships","iam_grants",
      "connector_credentials","connector_credential_operations","connector_credential_versions","connector_credential_grants",
      "connector_activations","connector_shares","aws_connector_setups","exec_policies","exec_policy_current","exec_approvals",
      "schema_control"].map(collection => grant(collection,"find")),
    grant("iam_organisations","find","update"),grant("workspace_modes","find","update"),
    grant("audit_events","insert"),grant("","listCollections","listIndexes"),
    grant("exec_records","find","update"),grant("exec_traces","find","insert","remove")
  ];
  const ordinary = [...authority.filter(privilege => privilege.resource.collection !== "exec_records"),
    grant("exec_outbox","insert"),
    ...["profile_bindings","profile_versions","exec_definitions","exec_content","exec_starts","exec_events","exec_checkpoints","exec_model_results",
      "exec_evidence"].map(collection => grant(collection,"find","insert")),
    ...["exec_records","exec_invocations","exec_attempts","exec_pending","exec_models","exec_continuity"]
      .map(collection => grant(collection,"find","insert","update"))
  ];
  const protectedWorker = [...authority,
    ...["profile_bindings","profile_versions","exec_definitions","exec_evidence","exec_content"].map(collection => grant(collection,"find")),
    grant("exec_invocations","find","update"),grant("exec_attempts","find","update"),
    ...(provider === "mongodb" ? ["secret_material","secret_vault","secret_vault_fence"].map(collection => grant(collection,"find")) : [])
  ];
  return { "aws-acceptance-ordinary": ordinary,"aws-acceptance-protected": protectedWorker };
}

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
