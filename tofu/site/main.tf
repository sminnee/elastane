# A site: a CloudFront distribution and an ACM certificate, with an S3
# bucket, a Lambda function behind a function URL, and a DynamoDB table.
# Every resource is pay-per-request. Grants to principals live in
# tofu/github-roles, or in the caller. The resource policies here name only
# this distribution.

data "aws_caller_identity" "current" {
  lifecycle {
    postcondition {
      condition     = length("${var.name}-${self.account_id}") <= 63
      error_message = "name is too long: the bucket name \"<name>-<account id>\" must have 63 characters at most."
    }
  }
}

locals {
  bucket     = "${var.name}-${data.aws_caller_identity.current.account_id}"
  bucket_arn = "arn:aws:s3:::${local.bucket}"

  # AWS's managed cache and origin request policies.
  caching_optimized_policy_id             = "658327ea-f89d-4fab-a63d-7e88639e58f6"
  caching_disabled_policy_id              = "4135ea2d-6df8-44a3-9df3-4b5a84be39ad"
  all_viewer_except_host_header_policy_id = "b689b0a8-53d0-40ab-baf2-68738e2966ac"

  s3_origin_id       = "s3"
  function_origin_id = "function"

  all_methods = ["GET", "HEAD", "OPTIONS", "PUT", "POST", "PATCH", "DELETE"]
}

# ---------------------------------------------------------------------------
# S3

resource "aws_s3_bucket" "site" {
  count  = var.s3 ? 1 : 0
  bucket = local.bucket
}

resource "aws_s3_bucket_public_access_block" "site" {
  count  = var.s3 ? 1 : 0
  bucket = aws_s3_bucket.site[0].id

  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

# SSE-S3: the publish role has no KMS grant.
resource "aws_s3_bucket_server_side_encryption_configuration" "site" {
  count  = var.s3 ? 1 : 0
  bucket = aws_s3_bucket.site[0].id

  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

resource "aws_s3_bucket_ownership_controls" "site" {
  count  = var.s3 ? 1 : 0
  bucket = aws_s3_bucket.site[0].id

  rule {
    object_ownership = "BucketOwnerEnforced"
  }
}

data "aws_iam_policy_document" "bucket" {
  count = var.s3 ? 1 : 0

  statement {
    sid       = "SiteDistributionReads"
    actions   = ["s3:GetObject"]
    resources = ["${local.bucket_arn}/*"]

    principals {
      type        = "Service"
      identifiers = ["cloudfront.amazonaws.com"]
    }

    condition {
      test     = "StringEquals"
      variable = "AWS:SourceArn"
      values   = [aws_cloudfront_distribution.site.arn]
    }
  }
}

resource "aws_s3_bucket_policy" "site" {
  count  = var.s3 ? 1 : 0
  bucket = aws_s3_bucket.site[0].id
  policy = data.aws_iam_policy_document.bucket[0].json

  depends_on = [aws_s3_bucket_public_access_block.site]
}

resource "aws_cloudfront_origin_access_control" "site" {
  count                             = var.s3 ? 1 : 0
  name                              = local.bucket
  description                       = "CloudFront reads the ${var.domain} bucket"
  origin_access_control_origin_type = "s3"
  signing_behavior                  = "always"
  signing_protocol                  = "sigv4"
}

# ---------------------------------------------------------------------------
# Lambda

# The function's code until the first `elastane deploy`: 503 "not deployed".
data "archive_file" "placeholder" {
  count       = var.lambda ? 1 : 0
  type        = "zip"
  source_file = "${path.module}/placeholder/index.mjs"
  output_path = "${path.module}/placeholder.zip"
}

# Exists before the function, so tofu owns it and sets the retention.
resource "aws_cloudwatch_log_group" "function" {
  count             = var.lambda ? 1 : 0
  name              = "/aws/lambda/${var.name}"
  retention_in_days = 30
}

resource "aws_lambda_function" "site" {
  count = var.lambda ? 1 : 0

  function_name    = var.name
  role             = var.function_role_arn
  runtime          = "nodejs24.x"
  architectures    = ["arm64"]
  handler          = "index.handler"
  memory_size      = var.lambda_memory
  timeout          = var.lambda_timeout
  filename         = data.archive_file.placeholder[0].output_path
  source_code_hash = data.archive_file.placeholder[0].output_base64sha256

  dynamic "environment" {
    for_each = var.dynamodb ? [1] : []

    content {
      variables = { ELASTANE_TABLE = aws_dynamodb_table.site[0].name }
    }
  }

  # `elastane deploy` owns the code. A later apply must not replace it.
  lifecycle {
    ignore_changes = [filename, source_code_hash]
  }

  depends_on = [aws_cloudwatch_log_group.function]
}

resource "aws_lambda_function_url" "site" {
  count              = var.lambda ? 1 : 0
  function_name      = aws_lambda_function.site[0].function_name
  authorization_type = "AWS_IAM"
  invoke_mode        = "BUFFERED"
}

resource "aws_cloudfront_origin_access_control" "function" {
  count                             = var.lambda ? 1 : 0
  name                              = "${var.name}-function"
  description                       = "CloudFront calls the ${var.domain} function"
  origin_access_control_origin_type = "lambda"
  signing_behavior                  = "always"
  signing_protocol                  = "sigv4"
}

# A CloudFront OAC call to a function URL needs both InvokeFunctionUrl and
# InvokeFunction. Each names only this distribution.
resource "aws_lambda_permission" "cloudfront_url" {
  count                  = var.lambda ? 1 : 0
  statement_id           = "SiteDistributionInvokesUrl"
  function_name          = aws_lambda_function.site[0].function_name
  action                 = "lambda:InvokeFunctionUrl"
  principal              = "cloudfront.amazonaws.com"
  source_arn             = aws_cloudfront_distribution.site.arn
  function_url_auth_type = "AWS_IAM"
}

resource "aws_lambda_permission" "cloudfront_invoke" {
  count                    = var.lambda ? 1 : 0
  statement_id             = "SiteDistributionInvokes"
  function_name            = aws_lambda_function.site[0].function_name
  action                   = "lambda:InvokeFunction"
  principal                = "cloudfront.amazonaws.com"
  source_arn               = aws_cloudfront_distribution.site.arn
  invoked_via_function_url = true
}

# ---------------------------------------------------------------------------
# DynamoDB

resource "aws_dynamodb_table" "site" {
  count                       = var.dynamodb ? 1 : 0
  name                        = var.name
  billing_mode                = "PAY_PER_REQUEST"
  hash_key                    = "pk"
  range_key                   = "sk"
  deletion_protection_enabled = true

  attribute {
    name = "pk"
    type = "S"
  }

  attribute {
    name = "sk"
    type = "S"
  }

  # Each index key not already defined above.
  dynamic "attribute" {
    for_each = {
      for k in flatten([
        for i in var.dynamodb_indexes : concat(
          [{ name = i.hash_key, type = i.hash_key_type }],
          i.range_key == null ? [] : [{ name = i.range_key, type = i.range_key_type }],
        )
      ]) : k.name => k.type... if !contains(["pk", "sk"], k.name)
    }

    content {
      name = attribute.key
      type = attribute.value[0]
    }
  }

  dynamic "global_secondary_index" {
    for_each = var.dynamodb_indexes

    content {
      name            = global_secondary_index.value.name
      hash_key        = global_secondary_index.value.hash_key
      range_key       = global_secondary_index.value.range_key
      projection_type = "ALL"
    }
  }

  ttl {
    attribute_name = "ttl"
    enabled        = true
  }

  point_in_time_recovery {
    enabled = true
  }
}

# ---------------------------------------------------------------------------
# CloudFront Function

# For the site's own rewrites, such as /posts/<slug>/ to /posts/<slug>/index.html.
resource "aws_cloudfront_function" "viewer_request" {
  count = var.viewer_request_function ? 1 : 0

  name    = "${var.name}-viewer-request"
  runtime = "cloudfront-js-2.0"
  comment = "viewer-request for ${var.domain}"
  code    = file("${path.module}/viewer-request/index.js")
  publish = true

  # `elastane deploy` owns the code. A later apply must not replace it.
  lifecycle {
    ignore_changes = [code]
  }
}

# ---------------------------------------------------------------------------
# CloudFront and the certificate

resource "aws_acm_certificate" "site" {
  provider = aws.us_east_1

  domain_name       = var.domain
  validation_method = "DNS"

  lifecycle {
    create_before_destroy = true
  }
}

# Waits until the certificate is ISSUED. CloudFront refuses an alias whose
# certificate is not issued.
resource "aws_acm_certificate_validation" "site" {
  count    = var.custom_domain ? 1 : 0
  provider = aws.us_east_1

  certificate_arn = aws_acm_certificate.site.arn
}

resource "aws_cloudfront_distribution" "site" {
  enabled             = true
  comment             = var.domain
  default_root_object = var.s3 ? "index.html" : null
  http_version        = "http2and3"
  is_ipv6_enabled     = true
  price_class         = var.price_class
  aliases             = var.custom_domain ? [var.domain] : []

  dynamic "origin" {
    for_each = var.s3 ? [1] : []

    content {
      origin_id                = local.s3_origin_id
      domain_name              = aws_s3_bucket.site[0].bucket_regional_domain_name
      origin_access_control_id = aws_cloudfront_origin_access_control.site[0].id
    }
  }

  dynamic "origin" {
    for_each = var.lambda ? [1] : []

    content {
      origin_id                = local.function_origin_id
      domain_name              = trimsuffix(trimprefix(aws_lambda_function_url.site[0].function_url, "https://"), "/")
      origin_access_control_id = aws_cloudfront_origin_access_control.function[0].id

      custom_origin_config {
        http_port              = 80
        https_port             = 443
        origin_protocol_policy = "https-only"
        origin_ssl_protocols   = ["TLSv1.2"]
      }
    }
  }

  # Without S3, every path goes to the function.
  default_cache_behavior {
    target_origin_id         = var.s3 ? local.s3_origin_id : local.function_origin_id
    viewer_protocol_policy   = "redirect-to-https"
    allowed_methods          = var.s3 ? ["GET", "HEAD"] : local.all_methods
    cached_methods           = ["GET", "HEAD"]
    compress                 = true
    cache_policy_id          = var.s3 ? local.caching_optimized_policy_id : local.caching_disabled_policy_id
    origin_request_policy_id = var.s3 ? null : local.all_viewer_except_host_header_policy_id

    dynamic "function_association" {
      for_each = var.viewer_request_function ? [1] : []

      content {
        event_type   = "viewer-request"
        function_arn = aws_cloudfront_function.viewer_request[0].arn
      }
    }
  }

  # With S3, /api/* goes to the function. The path reaches it unchanged.
  dynamic "ordered_cache_behavior" {
    for_each = var.s3 && var.lambda ? [1] : []

    content {
      path_pattern             = "/api/*"
      target_origin_id         = local.function_origin_id
      viewer_protocol_policy   = "redirect-to-https"
      allowed_methods          = local.all_methods
      cached_methods           = ["GET", "HEAD"]
      compress                 = true
      cache_policy_id          = local.caching_disabled_policy_id
      origin_request_policy_id = local.all_viewer_except_host_header_policy_id
    }
  }

  # A missing key gives 403 through the OAC. 404 is listed for a bucket that
  # can list its keys.
  dynamic "custom_error_response" {
    for_each = var.error_page == null ? [] : [403, 404]

    content {
      error_code            = custom_error_response.value
      response_code         = var.error_page.status
      response_page_path    = var.error_page.path
      error_caching_min_ttl = 10
    }
  }

  restrictions {
    geo_restriction {
      restriction_type = "none"
    }
  }

  viewer_certificate {
    cloudfront_default_certificate = !var.custom_domain
    acm_certificate_arn            = var.custom_domain ? aws_acm_certificate_validation.site[0].certificate_arn : null
    ssl_support_method             = var.custom_domain ? "sni-only" : null
    minimum_protocol_version       = var.custom_domain ? "TLSv1.2_2021" : null
  }
}
