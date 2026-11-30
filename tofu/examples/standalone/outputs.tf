output "github_environment_variables" {
  description = "The variables of the GitHub Environment that the deploy workflow reads."
  value = { for k, v in {
    AWS_PUBLISH_ROLE_ARN         = module.roles.publish_role_arn
    SITE_BUCKET                  = module.site.bucket_name
    SITE_DISTRIBUTION_ID         = module.site.distribution_id
    SITE_FUNCTION_NAME           = module.site.function_name
    SITE_VIEWER_REQUEST_FUNCTION = module.site.viewer_request_function_name
  } : k => v if v != null }
}

output "certificate_validation_records" {
  description = "Add these CNAMEs to validate the certificate."
  value       = module.site.certificate_validation_records
}

output "site_cname" {
  description = "Add a CNAME from the domain to this name."
  value       = module.site.distribution_domain_name
}
