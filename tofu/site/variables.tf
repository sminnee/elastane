variable "name" {
  description = "Names the site's resources: the bucket <name>-<account id>, the function, its log group and the table."
  type        = string

  # The bucket-name length is checked on data.aws_caller_identity.current,
  # because a validation cannot read the account id.
  validation {
    condition     = can(regex("^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$", var.name))
    error_message = "name must be a lowercase DNS label: a-z, 0-9 and \"-\", with no \"-\" at either end."
  }
}

variable "domain" {
  description = "The site's hostname, such as guestbook.example.com."
  type        = string

  validation {
    condition     = length(var.domain) <= 253 && can(regex("^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\\.)+[a-z]{2,63}$", var.domain))
    error_message = "domain must be a lowercase DNS hostname, such as guestbook.example.com."
  }
}

variable "custom_domain" {
  description = "Serve domain with the site certificate. Set it to true only when the validation CNAME and the site CNAME resolve. The apply waits until the certificate is issued."
  type        = bool
  default     = false
}

variable "price_class" {
  description = "CloudFront price class. The cheaper classes leave out the Australia and New Zealand edge locations."
  type        = string
  default     = "PriceClass_All"
}

variable "s3" {
  description = "A bucket for static files, behind the distribution."
  type        = bool
  default     = true
}

variable "lambda" {
  description = "A function behind the distribution: /api/* with s3, every path without it."
  type        = bool
  default     = false

  validation {
    condition     = var.s3 || var.lambda
    error_message = "A site needs an origin: set s3, lambda, or both."
  }
}

variable "dynamodb" {
  description = "A table for the function. The function gets its name in ELASTANE_TABLE."
  type        = bool
  default     = false

  validation {
    condition     = !var.dynamodb || var.lambda
    error_message = "dynamodb = true needs lambda = true: only the function reads the table."
  }
}

variable "dynamodb_indexes" {
  description = "Global secondary indexes on the table, each projecting all attributes. Declare the same ones in localDynamoDB({ indexes }) for dev. A key type is S or N."
  type = list(object({
    name           = string
    hash_key       = string
    hash_key_type  = optional(string, "S")
    range_key      = optional(string)
    range_key_type = optional(string, "S")
  }))
  default = []

  validation {
    condition     = length(var.dynamodb_indexes) == 0 || var.dynamodb
    error_message = "dynamodb_indexes needs dynamodb = true."
  }

  validation {
    condition     = alltrue([for i in var.dynamodb_indexes : contains(["S", "N"], i.hash_key_type) && contains(["S", "N"], i.range_key_type)])
    error_message = "Each index key type must be S or N."
  }

  validation {
    condition     = alltrue([for i in var.dynamodb_indexes : can(regex("^[A-Za-z0-9_.-]{3,255}$", i.name)) && i.range_key != i.hash_key])
    error_message = "Each index name must be 3 to 255 of A-Z, a-z, 0-9, \"_\", \"-\" and \".\", and an index's range_key must differ from its hash_key."
  }

  validation {
    condition     = length(distinct([for i in var.dynamodb_indexes : i.name])) == length(var.dynamodb_indexes)
    error_message = "Each index needs its own name."
  }

  # The table defines each attribute once, and pk and sk are strings.
  validation {
    condition = alltrue([
      for name, types in {
        for k in concat(
          [{ name = "pk", type = "S" }, { name = "sk", type = "S" }],
          flatten([
            for i in var.dynamodb_indexes : concat(
              [{ name = i.hash_key, type = i.hash_key_type }],
              i.range_key == null ? [] : [{ name = i.range_key, type = i.range_key_type }],
            )
          ]),
        ) : k.name => k.type...
      } : length(distinct(types)) == 1
    ])
    error_message = "An attribute must have one type in every index, and pk and sk are S."
  }
}

variable "function_role_arn" {
  description = "The function's execution role. tofu/github-roles makes one. Needed with lambda."
  type        = string
  default     = null

  validation {
    condition     = !var.lambda || var.function_role_arn != null
    error_message = "lambda = true needs function_role_arn."
  }
}

variable "lambda_memory" {
  description = "The function's memory, in MB."
  type        = number
  default     = 256
}

variable "lambda_timeout" {
  description = "The function's timeout, in seconds."
  type        = number
  default     = 10
}

variable "viewer_request_function" {
  description = "A CloudFront Function, <name>-viewer-request, on each viewer request of the default cache behaviour: with s3, every path but /api/*. It passes requests through until `elastane deploy --viewer-request` replaces its code."
  type        = bool
  default     = false

  validation {
    condition     = !var.viewer_request_function || length(var.name) <= 49
    error_message = "viewer_request_function = true needs a name of 49 characters at most: the function name \"<name>-viewer-request\" must have 64 at most."
  }
}

variable "error_page" {
  description = "The page for a missing key: CloudFront serves `path` with `status` 404, or 200 for a single-page app's `/index.html`. Needs lambda = false."
  type = object({
    path   = string
    status = number
  })
  default = null

  # Conditionals, not ||: OpenTofu evaluates both sides, and .path on null
  # fails. can() turns a null path into a failed check, not an error.
  validation {
    condition     = var.error_page == null ? true : can(regex("^/", var.error_page.path))
    error_message = "error_page.path must start with \"/\", such as /404.html."
  }

  validation {
    condition     = var.error_page == null ? true : contains([404, 200], var.error_page.status)
    error_message = "error_page.status must be 404, or 200 for a single-page app's /index.html."
  }

  validation {
    condition     = var.error_page == null ? true : !var.lambda
    error_message = "error_page needs lambda = false: custom error responses apply to the whole distribution and would replace the /api/* 403 and 404 bodies."
  }
}
