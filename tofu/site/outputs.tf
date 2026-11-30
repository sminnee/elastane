# Each output is null when its component is off.

output "bucket_name" {
  value = var.s3 ? aws_s3_bucket.site[0].bucket : null
}

output "bucket_arn" {
  value = var.s3 ? aws_s3_bucket.site[0].arn : null
}

output "distribution_id" {
  value = aws_cloudfront_distribution.site.id
}

output "distribution_arn" {
  value = aws_cloudfront_distribution.site.arn
}

output "distribution_domain_name" {
  description = "The distribution's *.cloudfront.net name: the target of the site CNAME."
  value       = aws_cloudfront_distribution.site.domain_name
}

output "function_name" {
  value = var.lambda ? aws_lambda_function.site[0].function_name : null
}

output "function_arn" {
  value = var.lambda ? aws_lambda_function.site[0].arn : null
}

output "log_group_arn" {
  value = var.lambda ? aws_cloudwatch_log_group.function[0].arn : null
}

output "table_name" {
  value = var.dynamodb ? aws_dynamodb_table.site[0].name : null
}

output "table_arn" {
  value = var.dynamodb ? aws_dynamodb_table.site[0].arn : null
}

output "certificate_validation_records" {
  description = "The CNAMEs that validate the certificate."
  value = [for o in aws_acm_certificate.site.domain_validation_options : {
    name  = o.resource_record_name
    type  = o.resource_record_type
    value = o.resource_record_value
  }]
}

output "viewer_request_function_name" {
  value = var.viewer_request_function ? aws_cloudfront_function.viewer_request[0].name : null
}

output "viewer_request_function_arn" {
  value = var.viewer_request_function ? aws_cloudfront_function.viewer_request[0].arn : null
}
