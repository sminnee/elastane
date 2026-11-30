variable "name" {
  description = "The site's name, as given to tofu/site. The roles are <name>-publish and <name>-function."
  type        = string
}

variable "github_oidc_provider_arn" {
  description = "ARN of the account's GitHub OIDC provider. An account has at most one for token.actions.githubusercontent.com."
  type        = string
}

variable "github_repo" {
  description = "GitHub repository (owner/name) of the site. Its deploy workflow can assume <name>-publish."
  type        = string

  validation {
    condition     = can(regex("^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$", var.github_repo))
    error_message = "github_repo must be owner/name."
  }
}

variable "github_environment" {
  description = "The GitHub Environment of github_repo that <name>-publish trusts. Give it a branch policy that allows only main."
  type        = string

  # sub uses StringEquals. The pattern refuses ":", so a name cannot forge
  # another sub.
  validation {
    condition     = can(regex("^[A-Za-z0-9_.-]+$", var.github_environment))
    error_message = "github_environment must be a GitHub Environment name: letters, digits, \"_\", \".\" or \"-\"."
  }
}

# The flags say which components the site has. They are inputs, not tests
# on the ARNs, because an ARN is unknown until the site is applied.
variable "s3" {
  type    = bool
  default = true
}

variable "lambda" {
  type    = bool
  default = false
}

variable "dynamodb" {
  type    = bool
  default = false
}

# From tofu/site's outputs.
variable "distribution_arn" {
  type = string
}

variable "bucket_arn" {
  type    = string
  default = null
}

variable "function_arn" {
  type    = string
  default = null
}

variable "log_group_arn" {
  type    = string
  default = null
}

variable "table_arn" {
  type    = string
  default = null
}

variable "viewer_request_function" {
  description = "The site has a viewer-request function: the publish role may update and publish it."
  type        = bool
  default     = false
}

variable "viewer_request_function_arn" {
  description = "From tofu/site's viewer_request_function_arn. Needed with viewer_request_function."
  type        = string
  default     = null

  validation {
    condition     = !var.viewer_request_function || var.viewer_request_function_arn != null
    error_message = "viewer_request_function = true needs viewer_request_function_arn."
  }
}
