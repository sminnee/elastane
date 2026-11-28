terraform {
  required_version = ">= 1.9"

  required_providers {
    aws = {
      source                = "hashicorp/aws"
      version               = ">= 6.28, < 7.0"
      configuration_aliases = [aws.us_east_1]
      # 6.28 added invoked_via_function_url to aws_lambda_permission.
    }
    archive = {
      source  = "hashicorp/archive"
      version = "~> 2.0"
    }
  }
}
