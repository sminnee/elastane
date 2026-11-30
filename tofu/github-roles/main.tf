# The two roles of a standalone site: <name>-publish, for the site repo's
# deploy workflow, and <name>-function, the function's execution role.
#
# The execution role's ARN feeds tofu/site, and its policy reads tofu/site's
# outputs. OpenTofu links values, not whole modules, so there is no cycle.

terraform {
  required_version = ">= 1.9"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = ">= 6.28, < 7.0"
    }
  }
}

# ---------------------------------------------------------------------------
# <name>-publish

# A job in an Environment has no branch in its sub.
data "aws_iam_policy_document" "publish_trust" {
  statement {
    sid     = "GitHubSitePublish"
    actions = ["sts:AssumeRoleWithWebIdentity"]

    principals {
      type        = "Federated"
      identifiers = [var.github_oidc_provider_arn]
    }

    condition {
      test     = "StringEquals"
      variable = "token.actions.githubusercontent.com:aud"
      values   = ["sts.amazonaws.com"]
    }

    condition {
      test     = "StringEquals"
      variable = "token.actions.githubusercontent.com:sub"
      values   = ["repo:${var.github_repo}:environment:${var.github_environment}"]
    }
  }
}

# Only the actions of `elastane deploy`.
data "aws_iam_policy_document" "publish" {
  dynamic "statement" {
    for_each = var.s3 ? [1] : []

    content {
      sid       = "ListSiteBucket"
      actions   = ["s3:ListBucket"]
      resources = [var.bucket_arn]
    }
  }

  dynamic "statement" {
    for_each = var.s3 ? [1] : []

    content {
      sid       = "WriteSiteObjects"
      actions   = ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"]
      resources = ["${var.bucket_arn}/*"]
    }
  }

  statement {
    sid       = "InvalidateSiteDistribution"
    actions   = ["cloudfront:CreateInvalidation"]
    resources = [var.distribution_arn]
  }

  dynamic "statement" {
    for_each = var.lambda ? [1] : []

    content {
      sid       = "UpdateSiteFunction"
      actions   = ["lambda:UpdateFunctionCode", "lambda:GetFunction"]
      resources = [var.function_arn]
    }
  }

  dynamic "statement" {
    for_each = var.viewer_request_function ? [1] : []

    content {
      sid       = "PublishSiteViewerRequestFunction"
      actions   = ["cloudfront:DescribeFunction", "cloudfront:UpdateFunction", "cloudfront:PublishFunction"]
      resources = [var.viewer_request_function_arn]
    }
  }
}

resource "aws_iam_role" "publish" {
  name               = "${var.name}-publish"
  assume_role_policy = data.aws_iam_policy_document.publish_trust.json
}

resource "aws_iam_role_policy" "publish" {
  name   = "publish"
  role   = aws_iam_role.publish.id
  policy = data.aws_iam_policy_document.publish.json
}

# ---------------------------------------------------------------------------
# <name>-function

data "aws_iam_policy_document" "function_trust" {
  statement {
    sid     = "LambdaAssumes"
    actions = ["sts:AssumeRole"]

    principals {
      type        = "Service"
      identifiers = ["lambda.amazonaws.com"]
    }
  }
}

data "aws_iam_policy_document" "function" {
  count = var.lambda ? 1 : 0

  statement {
    sid       = "WriteSiteLogs"
    actions   = ["logs:CreateLogStream", "logs:PutLogEvents"]
    resources = ["${var.log_group_arn}:*"]
  }

  dynamic "statement" {
    for_each = var.dynamodb ? [1] : []

    content {
      sid = "UseSiteTable"
      actions = [
        "dynamodb:GetItem",
        "dynamodb:PutItem",
        "dynamodb:UpdateItem",
        "dynamodb:DeleteItem",
        "dynamodb:Query",
        "dynamodb:BatchGetItem",
        "dynamodb:BatchWriteItem",
        "dynamodb:ConditionCheckItem",
        "dynamodb:Scan",
      ]
      resources = [var.table_arn]
    }
  }

  # A Query or Scan on an index names the index.
  dynamic "statement" {
    for_each = var.dynamodb ? [1] : []

    content {
      sid       = "ReadSiteIndexes"
      actions   = ["dynamodb:Query", "dynamodb:Scan"]
      resources = ["${var.table_arn}/index/*"]
    }
  }
}

resource "aws_iam_role" "function" {
  count              = var.lambda ? 1 : 0
  name               = "${var.name}-function"
  assume_role_policy = data.aws_iam_policy_document.function_trust.json
}

resource "aws_iam_role_policy" "function" {
  count  = var.lambda ? 1 : 0
  name   = "function"
  role   = aws_iam_role.function[0].id
  policy = data.aws_iam_policy_document.function[0].json
}
