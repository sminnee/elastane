output "publish_role_arn" {
  value = aws_iam_role.publish.arn
}

output "function_role_arn" {
  description = "The execution role, for tofu/site's function_role_arn. Null without lambda."
  value       = var.lambda ? aws_iam_role.function[0].arn : null
}
