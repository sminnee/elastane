# A standalone site: tofu/site and tofu/github-roles, with the account's
# GitHub OIDC provider. Copy this root into your infra repo, and change the
# module sources to these, with <version> as the elastane version you use:
#   git::https://github.com/sminnee/elastane//tofu/site?ref=v<version>
#   git::https://github.com/sminnee/elastane//tofu/github-roles?ref=v<version>

variable "region" {
  type    = string
  default = "ap-southeast-6"
}

variable "name" {
  description = "Names the site's resources, such as guestbook."
  type        = string
}

variable "domain" {
  description = "The site's hostname, such as guestbook.example.com."
  type        = string
}

variable "custom_domain" {
  description = "false for the first apply. true when the DNS records resolve."
  type        = bool
  default     = false
}

variable "github_repo" {
  description = "The site repo, owner/name."
  type        = string
}

variable "github_environment" {
  description = "The GitHub Environment of the deploy job."
  type        = string
  default     = "site"
}

variable "github_oidc_provider_arn" {
  description = "The account's GitHub OIDC provider, when it has one. When null, this root makes it."
  type        = string
  default     = null
}

variable "s3" {
  type    = bool
  default = true
}

variable "lambda" {
  type    = bool
  default = true
}

variable "dynamodb" {
  type    = bool
  default = true
}

variable "dynamodb_indexes" {
  description = "Global secondary indexes on the table. See tofu/site."
  type = list(object({
    name           = string
    hash_key       = string
    hash_key_type  = optional(string, "S")
    range_key      = optional(string)
    range_key_type = optional(string, "S")
  }))
  default = []
}

variable "viewer_request_function" {
  description = "A CloudFront Function on each viewer request. See tofu/site."
  type        = bool
  default     = false
}

variable "error_page" {
  description = "The page for a missing key. See tofu/site."
  type = object({
    path   = string
    status = number
  })
  default = null
}

# An account has at most one OIDC provider for this URL.
resource "aws_iam_openid_connect_provider" "github" {
  count          = var.github_oidc_provider_arn == null ? 1 : 0
  url            = "https://token.actions.githubusercontent.com"
  client_id_list = ["sts.amazonaws.com"]
}

module "site" {
  source = "../../site"
  providers = {
    aws           = aws
    aws.us_east_1 = aws.us_east_1
  }

  name              = var.name
  domain            = var.domain
  custom_domain     = var.custom_domain
  s3                = var.s3
  lambda            = var.lambda
  dynamodb          = var.dynamodb
  dynamodb_indexes  = var.dynamodb_indexes
  function_role_arn = module.roles.function_role_arn

  viewer_request_function = var.viewer_request_function
  error_page              = var.error_page
}

module "roles" {
  source = "../../github-roles"

  name                     = var.name
  github_oidc_provider_arn = coalesce(var.github_oidc_provider_arn, one(aws_iam_openid_connect_provider.github[*].arn))
  github_repo              = var.github_repo
  github_environment       = var.github_environment

  s3                      = var.s3
  lambda                  = var.lambda
  dynamodb                = var.dynamodb
  viewer_request_function = var.viewer_request_function

  distribution_arn = module.site.distribution_arn
  bucket_arn       = module.site.bucket_arn
  function_arn     = module.site.function_arn
  log_group_arn    = module.site.log_group_arn
  table_arn        = module.site.table_arn

  viewer_request_function_arn = module.site.viewer_request_function_arn
}
