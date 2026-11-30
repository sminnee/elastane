# The wiring of the standalone root: its outputs give the GitHub Environment
# variables. tofu/github-roles/tests holds the role policies. Every resource
# is overridden, so the apply runs call no AWS.

provider "aws" {
  region                      = "ap-southeast-6"
  access_key                  = "test"
  secret_key                  = "test"
  skip_credentials_validation = true
  skip_requesting_account_id  = true
  skip_metadata_api_check     = true
}

provider "aws" {
  alias                       = "us_east_1"
  region                      = "us-east-1"
  access_key                  = "test"
  secret_key                  = "test"
  skip_credentials_validation = true
  skip_requesting_account_id  = true
  skip_metadata_api_check     = true
}

override_data {
  target = module.site.data.aws_caller_identity.current
  values = { account_id = "123456789012" }
}

override_resource {
  target = aws_iam_openid_connect_provider.github
  values = { arn = "arn:aws:iam::123456789012:oidc-provider/token.actions.githubusercontent.com" }
}

override_resource {
  target = module.site.aws_cloudfront_distribution.site
  values = {
    id          = "EDIST"
    arn         = "arn:aws:cloudfront::123456789012:distribution/EDIST"
    domain_name = "d111.cloudfront.net"
  }
}

override_resource {
  target = module.site.aws_s3_bucket.site
  values = { arn = "arn:aws:s3:::demo-123456789012" }
}

override_resource {
  target = module.site.aws_s3_bucket_public_access_block.site
}

override_resource {
  target = module.site.aws_s3_bucket_server_side_encryption_configuration.site
}

override_resource {
  target = module.site.aws_s3_bucket_ownership_controls.site
}

override_resource {
  target = module.site.aws_s3_bucket_policy.site
}

override_resource {
  target = module.site.aws_cloudfront_origin_access_control.site
}

override_resource {
  target = module.site.aws_cloudfront_origin_access_control.function
}

override_resource {
  target = module.site.aws_cloudwatch_log_group.function
  values = { arn = "arn:aws:logs:ap-southeast-6:123456789012:log-group:/aws/lambda/demo" }
}

override_resource {
  target = module.site.aws_lambda_function.site
  values = { arn = "arn:aws:lambda:ap-southeast-6:123456789012:function:demo" }
}

override_resource {
  target = module.site.aws_lambda_function_url.site
  values = { function_url = "https://abc123.lambda-url.ap-southeast-6.on.aws/" }
}

override_resource {
  target = module.site.aws_lambda_permission.cloudfront_url
}

override_resource {
  target = module.site.aws_lambda_permission.cloudfront_invoke
}

override_resource {
  target = module.site.aws_dynamodb_table.site
  values = { arn = "arn:aws:dynamodb:ap-southeast-6:123456789012:table/demo" }
}

override_resource {
  target = module.site.aws_acm_certificate.site
}

override_resource {
  target = module.site.aws_acm_certificate_validation.site
}

override_resource {
  target = module.site.aws_cloudfront_function.viewer_request
  values = { arn = "arn:aws:cloudfront::123456789012:function/demo-viewer-request" }
}

override_resource {
  target = module.roles.aws_iam_role.publish
  values = { arn = "arn:aws:iam::123456789012:role/demo-publish" }
}

override_resource {
  target = module.roles.aws_iam_role_policy.publish
}

override_resource {
  target = module.roles.aws_iam_role.function
  values = { arn = "arn:aws:iam::123456789012:role/demo-function" }
}

override_resource {
  target = module.roles.aws_iam_role_policy.function
}

variables {
  name        = "demo"
  domain      = "demo.example.com"
  github_repo = "acme/demo"
}

run "outputs_give_the_github_environment_variables" {
  command = apply

  variables {
    viewer_request_function = true
  }

  assert {
    condition = output.github_environment_variables == {
      AWS_PUBLISH_ROLE_ARN         = "arn:aws:iam::123456789012:role/demo-publish"
      SITE_BUCKET                  = "demo-123456789012"
      SITE_DISTRIBUTION_ID         = "EDIST"
      SITE_FUNCTION_NAME           = "demo"
      SITE_VIEWER_REQUEST_FUNCTION = "demo-viewer-request"
    }
    error_message = "Variables: ${jsonencode(output.github_environment_variables)}"
  }
}

run "outputs_leave_out_the_variables_of_components_that_are_off" {
  command = apply

  variables {
    lambda   = false
    dynamodb = false
  }

  assert {
    condition     = keys(output.github_environment_variables) == ["AWS_PUBLISH_ROLE_ARN", "SITE_BUCKET", "SITE_DISTRIBUTION_ID"]
    error_message = "Without Lambda and the viewer-request function, there must be no SITE_FUNCTION_NAME and no SITE_VIEWER_REQUEST_FUNCTION."
  }
}
