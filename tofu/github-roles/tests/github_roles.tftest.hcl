# The roles' trust and access. The site's ARNs are inputs, so a plan
# renders every policy. The expected policies are literals, not references to the config.

provider "aws" {
  region                      = "ap-southeast-6"
  access_key                  = "test"
  secret_key                  = "test"
  skip_credentials_validation = true
  skip_requesting_account_id  = true
  skip_metadata_api_check     = true
}

variables {
  name                     = "demo"
  github_oidc_provider_arn = "arn:aws:iam::123456789012:oidc-provider/token.actions.githubusercontent.com"
  github_repo              = "acme/demo"
  github_environment       = "site"
  s3                       = true
  lambda                   = true
  dynamodb                 = true
  distribution_arn         = "arn:aws:cloudfront::123456789012:distribution/EDIST"
  bucket_arn               = "arn:aws:s3:::demo-123456789012"
  function_arn             = "arn:aws:lambda:ap-southeast-6:123456789012:function:demo"
  log_group_arn            = "arn:aws:logs:ap-southeast-6:123456789012:log-group:/aws/lambda/demo"
  table_arn                = "arn:aws:dynamodb:ap-southeast-6:123456789012:table/demo"
}

run "publish_role_trusts_only_the_site_environment" {
  command = plan

  assert {
    condition = jsondecode(aws_iam_role.publish.assume_role_policy).Statement == [{
      Sid       = "GitHubSitePublish"
      Effect    = "Allow"
      Action    = "sts:AssumeRoleWithWebIdentity"
      Principal = { Federated = "arn:aws:iam::123456789012:oidc-provider/token.actions.githubusercontent.com" }
      Condition = {
        StringEquals = {
          "token.actions.githubusercontent.com:aud" = "sts.amazonaws.com"
          "token.actions.githubusercontent.com:sub" = "repo:acme/demo:environment:site"
        }
      }
    }]
    error_message = "Publish trust: ${aws_iam_role.publish.assume_role_policy}"
  }
}

run "publish_role_can_only_deploy_the_site" {
  command = plan

  assert {
    condition = jsondecode(aws_iam_role_policy.publish.policy).Statement == [
      {
        Sid      = "ListSiteBucket"
        Effect   = "Allow"
        Action   = "s3:ListBucket"
        Resource = "arn:aws:s3:::demo-123456789012"
      },
      {
        Sid      = "WriteSiteObjects"
        Effect   = "Allow"
        Action   = ["s3:PutObject", "s3:GetObject", "s3:DeleteObject"]
        Resource = "arn:aws:s3:::demo-123456789012/*"
      },
      {
        Sid      = "InvalidateSiteDistribution"
        Effect   = "Allow"
        Action   = "cloudfront:CreateInvalidation"
        Resource = "arn:aws:cloudfront::123456789012:distribution/EDIST"
      },
      {
        Sid      = "UpdateSiteFunction"
        Effect   = "Allow"
        Action   = ["lambda:UpdateFunctionCode", "lambda:GetFunction"]
        Resource = "arn:aws:lambda:ap-southeast-6:123456789012:function:demo"
      },
    ]
    error_message = "Publish policy: ${aws_iam_role_policy.publish.policy}"
  }
}

run "publish_role_can_publish_only_the_viewer_request_function" {
  command = plan

  variables {
    viewer_request_function     = true
    viewer_request_function_arn = "arn:aws:cloudfront::123456789012:function/demo-viewer-request"
  }

  assert {
    condition = [for s in jsondecode(aws_iam_role_policy.publish.policy).Statement : s if s.Sid == "PublishSiteViewerRequestFunction"] == [{
      Sid      = "PublishSiteViewerRequestFunction"
      Effect   = "Allow"
      Action   = ["cloudfront:UpdateFunction", "cloudfront:PublishFunction", "cloudfront:DescribeFunction"]
      Resource = "arn:aws:cloudfront::123456789012:function/demo-viewer-request"
    }]
    error_message = "Publish policy: ${aws_iam_role_policy.publish.policy}"
  }
}

run "publish_role_without_viewer_request_function_has_no_function_grant" {
  command = plan

  assert {
    condition     = !contains([for s in jsondecode(aws_iam_role_policy.publish.policy).Statement : s.Sid], "PublishSiteViewerRequestFunction")
    error_message = "Without viewer_request_function, the publish role must have no CloudFront Function grant."
  }
}

run "publish_role_without_s3_has_no_bucket_grant" {
  command = plan

  variables {
    s3 = false
  }

  assert {
    condition     = [for s in jsondecode(aws_iam_role_policy.publish.policy).Statement : s.Sid] == ["InvalidateSiteDistribution", "UpdateSiteFunction"]
    error_message = "Without S3, the publish role must have no bucket grant."
  }
}

run "execution_role_is_for_lambda_and_uses_only_the_site" {
  command = plan

  assert {
    condition = jsondecode(aws_iam_role.function[0].assume_role_policy).Statement == [{
      Sid       = "LambdaAssumes"
      Effect    = "Allow"
      Action    = "sts:AssumeRole"
      Principal = { Service = "lambda.amazonaws.com" }
    }]
    error_message = "Execution trust: ${aws_iam_role.function[0].assume_role_policy}"
  }

  assert {
    condition = jsondecode(aws_iam_role_policy.function[0].policy).Statement == [
      {
        Sid      = "WriteSiteLogs"
        Effect   = "Allow"
        Action   = ["logs:PutLogEvents", "logs:CreateLogStream"]
        Resource = "arn:aws:logs:ap-southeast-6:123456789012:log-group:/aws/lambda/demo:*"
      },
      {
        Sid    = "UseSiteTable"
        Effect = "Allow"
        Action = [
          "dynamodb:UpdateItem",
          "dynamodb:Scan",
          "dynamodb:Query",
          "dynamodb:PutItem",
          "dynamodb:GetItem",
          "dynamodb:DeleteItem",
          "dynamodb:ConditionCheckItem",
          "dynamodb:BatchWriteItem",
          "dynamodb:BatchGetItem",
        ]
        Resource = "arn:aws:dynamodb:ap-southeast-6:123456789012:table/demo"
      },
      {
        Sid      = "ReadSiteIndexes"
        Effect   = "Allow"
        Action   = ["dynamodb:Scan", "dynamodb:Query"]
        Resource = "arn:aws:dynamodb:ap-southeast-6:123456789012:table/demo/index/*"
      },
    ]
    error_message = "Execution policy: ${aws_iam_role_policy.function[0].policy}"
  }
}

run "execution_role_without_dynamodb_has_no_table_grant" {
  command = plan

  variables {
    dynamodb = false
  }

  assert {
    condition     = [for s in jsondecode(aws_iam_role_policy.function[0].policy).Statement : s.Sid] == ["WriteSiteLogs"]
    error_message = "Without DynamoDB, the execution role must have no table grant."
  }
}


run "without_lambda_there_is_no_execution_role_and_no_function_grant" {
  command = plan

  variables {
    lambda       = false
    dynamodb     = false
    function_arn = null
  }

  assert {
    condition     = length(aws_iam_role.function) == 0 && [for s in jsondecode(aws_iam_role_policy.publish.policy).Statement : s.Sid] == ["ListSiteBucket", "WriteSiteObjects", "InvalidateSiteDistribution"]
    error_message = "Without Lambda, there must be no execution role and no function grant."
  }
}

run "rejects_a_viewer_request_function_without_its_arn" {
  command = plan

  variables {
    viewer_request_function = true
  }

  expect_failures = [var.viewer_request_function_arn]
}

run "rejects_an_environment_that_could_forge_sub" {
  command = plan

  variables {
    github_environment = "site:ref"
  }

  expect_failures = [var.github_environment]
}

run "rejects_a_repo_without_owner" {
  command = plan

  variables {
    github_repo = "demo"
  }

  expect_failures = [var.github_repo]
}

run "rejects_a_repo_that_could_forge_sub" {
  command = plan

  variables {
    github_repo = "acme/demo:environment:x"
  }

  expect_failures = [var.github_repo]
}
