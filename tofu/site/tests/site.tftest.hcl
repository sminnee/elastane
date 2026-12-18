# The policy runs use `command = apply` with every resource overridden, so no
# run calls AWS. The expected values are literals, not references to the config.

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
  target = data.aws_caller_identity.current
  values = { account_id = "123456789012" }
}

override_resource {
  target = aws_cloudfront_distribution.site
  values = {
    id          = "EDIST"
    arn         = "arn:aws:cloudfront::123456789012:distribution/EDIST"
    domain_name = "d111.cloudfront.net"
  }
}

override_resource {
  target = aws_s3_bucket.site
  values = {
    arn                         = "arn:aws:s3:::demo-123456789012"
    bucket_regional_domain_name = "demo-123456789012.s3.ap-southeast-6.amazonaws.com"
  }
}

override_resource {
  target = aws_s3_bucket_public_access_block.site
}

override_resource {
  target = aws_s3_bucket_server_side_encryption_configuration.site
}

override_resource {
  target = aws_s3_bucket_ownership_controls.site
}

override_resource {
  target = aws_s3_bucket_policy.site
}

override_resource {
  target = aws_cloudfront_origin_access_control.site
  values = { id = "EOACS3" }
}

override_resource {
  target = aws_cloudfront_origin_access_control.function
  values = { id = "EOACFN" }
}

override_resource {
  target = aws_cloudwatch_log_group.function
  values = { arn = "arn:aws:logs:ap-southeast-6:123456789012:log-group:/aws/lambda/demo" }
}

override_resource {
  target = aws_lambda_function.site
  values = { arn = "arn:aws:lambda:ap-southeast-6:123456789012:function:demo" }
}

override_resource {
  target = aws_lambda_function_url.site
  values = { function_url = "https://abc123.lambda-url.ap-southeast-6.on.aws/" }
}

override_resource {
  target = aws_lambda_permission.cloudfront_url
}

override_resource {
  target = aws_lambda_permission.cloudfront_invoke
}

override_resource {
  target = aws_dynamodb_table.site
  values = { arn = "arn:aws:dynamodb:ap-southeast-6:123456789012:table/demo" }
}

override_resource {
  target = aws_acm_certificate.site
  values = {
    arn = "arn:aws:acm:us-east-1:123456789012:certificate/demo"
    domain_validation_options = [{
      domain_name           = "demo.example.com"
      resource_record_name  = "_abc.demo.example.com."
      resource_record_type  = "CNAME"
      resource_record_value = "_xyz.acm-validations.aws."
    }]
  }
}

override_resource {
  target = aws_acm_certificate_validation.site
}

override_resource {
  target = aws_cloudfront_function.viewer_request
  values = { arn = "arn:aws:cloudfront::123456789012:function/demo-viewer-request" }
}

variables {
  name              = "demo"
  domain            = "demo.example.com"
  lambda            = true
  dynamodb          = true
  function_role_arn = "arn:aws:iam::123456789012:role/demo-function"
}

# ---------------------------------------------------------------------------
# Routing

run "with_s3_and_lambda_api_goes_to_the_function_and_the_rest_to_s3" {
  command = plan

  assert {
    condition = [for b in aws_cloudfront_distribution.site.ordered_cache_behavior : {
      path_pattern             = b.path_pattern
      target_origin_id         = b.target_origin_id
      allowed_methods          = b.allowed_methods
      cache_policy_id          = b.cache_policy_id
      origin_request_policy_id = b.origin_request_policy_id
      }] == [{
      path_pattern             = "/api/*"
      target_origin_id         = "function"
      allowed_methods          = toset(["GET", "HEAD", "OPTIONS", "PUT", "POST", "PATCH", "DELETE"])
      cache_policy_id          = "4135ea2d-6df8-44a3-9df3-4b5a84be39ad" # CachingDisabled
      origin_request_policy_id = "b689b0a8-53d0-40ab-baf2-68738e2966ac" # AllViewerExceptHostHeader
    }]
    error_message = "With S3 and Lambda, /api/* must go to the function with all methods, CachingDisabled and AllViewerExceptHostHeader."
  }

  assert {
    condition = {
      target_origin_id    = one(aws_cloudfront_distribution.site.default_cache_behavior).target_origin_id
      allowed_methods     = one(aws_cloudfront_distribution.site.default_cache_behavior).allowed_methods
      cache_policy_id     = one(aws_cloudfront_distribution.site.default_cache_behavior).cache_policy_id
      default_root_object = aws_cloudfront_distribution.site.default_root_object
      } == {
      target_origin_id    = "s3"
      allowed_methods     = toset(["GET", "HEAD"])
      cache_policy_id     = "658327ea-f89d-4fab-a63d-7e88639e58f6" # CachingOptimized
      default_root_object = "index.html"
    }
    error_message = "With S3, every other path must go to S3 with GET and HEAD and CachingOptimized: ${jsonencode(one(aws_cloudfront_distribution.site.default_cache_behavior))}"
  }
}

run "without_s3_every_path_goes_to_the_function" {
  command = plan

  variables {
    s3 = false
  }

  assert {
    condition = {
      target_origin_id         = one(aws_cloudfront_distribution.site.default_cache_behavior).target_origin_id
      allowed_methods          = one(aws_cloudfront_distribution.site.default_cache_behavior).allowed_methods
      cache_policy_id          = one(aws_cloudfront_distribution.site.default_cache_behavior).cache_policy_id
      origin_request_policy_id = one(aws_cloudfront_distribution.site.default_cache_behavior).origin_request_policy_id
      } == {
      target_origin_id         = "function"
      allowed_methods          = toset(["GET", "HEAD", "OPTIONS", "PUT", "POST", "PATCH", "DELETE"])
      cache_policy_id          = "4135ea2d-6df8-44a3-9df3-4b5a84be39ad" # CachingDisabled
      origin_request_policy_id = "b689b0a8-53d0-40ab-baf2-68738e2966ac" # AllViewerExceptHostHeader
    }
    error_message = "Without S3, every path must go to the function with the /api/* settings: ${jsonencode(one(aws_cloudfront_distribution.site.default_cache_behavior))}"
  }

  assert {
    condition     = length(aws_cloudfront_distribution.site.ordered_cache_behavior) == 0 && aws_cloudfront_distribution.site.default_root_object == null
    error_message = "Without S3, there must be no /api/* behaviour and no default root object."
  }
}

run "the_function_origin_is_the_url_host_signed_by_its_oac" {
  command = apply

  assert {
    condition     = [for o in aws_cloudfront_distribution.site.origin : o if o.origin_id == "function"][0].domain_name == "abc123.lambda-url.ap-southeast-6.on.aws" && [for o in aws_cloudfront_distribution.site.origin : o if o.origin_id == "function"][0].origin_access_control_id == "EOACFN"
    error_message = "The function origin must be the function URL's host, signed by the Lambda OAC."
  }

  assert {
    condition = (
      aws_cloudfront_origin_access_control.function[0].origin_access_control_origin_type == "lambda" &&
      aws_cloudfront_origin_access_control.function[0].signing_behavior == "always"
    )
    error_message = "The function OAC must always sign, for origin type lambda."
  }
}

# ---------------------------------------------------------------------------
# The viewer-request function

run "the_viewer_request_function_runs_on_the_default_behaviour" {
  command = apply

  variables {
    viewer_request_function = true
  }

  assert {
    condition = {
      name    = aws_cloudfront_function.viewer_request[0].name
      runtime = aws_cloudfront_function.viewer_request[0].runtime
      publish = aws_cloudfront_function.viewer_request[0].publish
      } == {
      name    = "demo-viewer-request"
      runtime = "cloudfront-js-2.0"
      publish = true
    }
    error_message = "The function must be demo-viewer-request, on cloudfront-js-2.0, published."
  }

  assert {
    condition = [for f in one(aws_cloudfront_distribution.site.default_cache_behavior).function_association : {
      event_type   = f.event_type
      function_arn = f.function_arn
      }] == [{
      event_type   = "viewer-request"
      function_arn = "arn:aws:cloudfront::123456789012:function/demo-viewer-request"
    }]
    error_message = "The default behaviour must run the function on viewer-request: ${jsonencode(one(aws_cloudfront_distribution.site.default_cache_behavior).function_association)}"
  }

  assert {
    condition     = alltrue([for b in aws_cloudfront_distribution.site.ordered_cache_behavior : length(b.function_association) == 0])
    error_message = "/api/* must not run the viewer-request function."
  }

  assert {
    condition     = output.viewer_request_function_name == "demo-viewer-request" && output.viewer_request_function_arn == "arn:aws:cloudfront::123456789012:function/demo-viewer-request"
    error_message = "The outputs must give the function's name and ARN."
  }
}

run "without_viewer_request_function_the_default_behaviour_runs_no_function" {
  command = plan

  assert {
    condition     = length(aws_cloudfront_function.viewer_request) == 0 && length(one(aws_cloudfront_distribution.site.default_cache_behavior).function_association) == 0
    error_message = "Without viewer_request_function, there must be no function and no association."
  }
}

# ---------------------------------------------------------------------------
# Error pages

run "an_error_page_answers_403_and_404_with_the_page_and_its_status" {
  command = plan

  variables {
    lambda     = false
    dynamodb   = false
    error_page = { path = "/404.html", status = 404 }
  }

  assert {
    condition = toset([for r in aws_cloudfront_distribution.site.custom_error_response : {
      error_code            = r.error_code
      response_code         = r.response_code
      response_page_path    = r.response_page_path
      error_caching_min_ttl = r.error_caching_min_ttl
      }]) == toset([
      { error_code = 403, response_code = 404, response_page_path = "/404.html", error_caching_min_ttl = 10 },
      { error_code = 404, response_code = 404, response_page_path = "/404.html", error_caching_min_ttl = 10 },
    ])
    error_message = "403 and 404 must serve /404.html with 404, cached 10 s: ${jsonencode(aws_cloudfront_distribution.site.custom_error_response)}"
  }
}

run "an_spa_error_page_answers_with_index_html_and_200" {
  command = plan

  variables {
    lambda     = false
    dynamodb   = false
    error_page = { path = "/index.html", status = 200 }
  }

  assert {
    condition = toset([for r in aws_cloudfront_distribution.site.custom_error_response : {
      error_code            = r.error_code
      response_code         = r.response_code
      response_page_path    = r.response_page_path
      error_caching_min_ttl = r.error_caching_min_ttl
      }]) == toset([
      { error_code = 403, response_code = 200, response_page_path = "/index.html", error_caching_min_ttl = 10 },
      { error_code = 404, response_code = 200, response_page_path = "/index.html", error_caching_min_ttl = 10 },
    ])
    error_message = "403 and 404 must serve /index.html with 200, cached 10 s: ${jsonencode(aws_cloudfront_distribution.site.custom_error_response)}"
  }
}

run "without_error_page_there_are_no_custom_error_responses" {
  command = plan

  assert {
    condition     = length(aws_cloudfront_distribution.site.custom_error_response) == 0
    error_message = "Without error_page, there must be no custom error responses."
  }
}

# ---------------------------------------------------------------------------
# Access

run "the_function_url_needs_iam_and_only_the_distribution_can_call_it" {
  command = apply

  assert {
    condition     = aws_lambda_function_url.site[0].authorization_type == "AWS_IAM"
    error_message = "The function URL must have auth type AWS_IAM, so a direct call gets 403."
  }

  assert {
    condition = [for p in [aws_lambda_permission.cloudfront_url[0], aws_lambda_permission.cloudfront_invoke[0]] : {
      action     = p.action
      principal  = p.principal
      source_arn = p.source_arn
      }] == [
      { action = "lambda:InvokeFunctionUrl", principal = "cloudfront.amazonaws.com", source_arn = "arn:aws:cloudfront::123456789012:distribution/EDIST" },
      { action = "lambda:InvokeFunction", principal = "cloudfront.amazonaws.com", source_arn = "arn:aws:cloudfront::123456789012:distribution/EDIST" },
    ]
    error_message = "The Lambda permissions must name only cloudfront.amazonaws.com and this distribution."
  }

  assert {
    condition     = aws_lambda_permission.cloudfront_url[0].function_url_auth_type == "AWS_IAM" && aws_lambda_permission.cloudfront_invoke[0].invoked_via_function_url
    error_message = "The permissions must apply to calls through the IAM function URL."
  }
}

run "only_the_site_distribution_reads_the_bucket" {
  command = apply

  assert {
    condition = jsondecode(aws_s3_bucket_policy.site[0].policy).Statement == [{
      Sid       = "SiteDistributionReads"
      Effect    = "Allow"
      Action    = "s3:GetObject"
      Resource  = "arn:aws:s3:::demo-123456789012/*"
      Principal = { Service = "cloudfront.amazonaws.com" }
      Condition = {
        StringEquals = { "AWS:SourceArn" = "arn:aws:cloudfront::123456789012:distribution/EDIST" }
      }
    }]
    error_message = "Bucket policy: ${aws_s3_bucket_policy.site[0].policy}"
  }

  assert {
    condition = (
      aws_s3_bucket_public_access_block.site[0].block_public_acls &&
      aws_s3_bucket_public_access_block.site[0].block_public_policy &&
      aws_s3_bucket_public_access_block.site[0].ignore_public_acls &&
      aws_s3_bucket_public_access_block.site[0].restrict_public_buckets
    )
    error_message = "The site bucket must block all public access."
  }
}

# ---------------------------------------------------------------------------
# The function's code

# The first apply makes the function with the placeholder. Then the code in
# the config changes, as when `elastane deploy` has run or the module's
# placeholder changes. The next plan must keep the code in the state.
run "first_apply" {
  command = apply
}

run "a_later_apply_does_not_replace_deployed_code" {
  command = plan

  override_data {
    target = data.archive_file.placeholder
    values = { output_base64sha256 = "b3RoZXIgY29kZQ==" }
  }

  assert {
    condition     = aws_lambda_function.site[0].source_code_hash != "b3RoZXIgY29kZQ=="
    error_message = "A later apply must not replace the deployed code: source_code_hash is ${aws_lambda_function.site[0].source_code_hash}."
  }
}

# The values the package expects: localDynamoDB() makes pk and sk, the
# README tells the app to filter on ttl, and `elastane deploy` zips
# index.mjs, which exports handler. No test ties the two sides.
run "the_table_and_handler_are_what_the_package_expects" {
  command = plan

  assert {
    condition = {
      hash_key  = aws_dynamodb_table.site[0].hash_key
      range_key = aws_dynamodb_table.site[0].range_key
      ttl       = one(aws_dynamodb_table.site[0].ttl).attribute_name
      handler   = aws_lambda_function.site[0].handler
      } == {
      hash_key  = "pk"
      range_key = "sk"
      ttl       = "ttl"
      handler   = "index.handler"
    }
    error_message = "The table keys, the TTL attribute and the handler must match the elastane package."
  }
}

run "the_function_gets_the_table_name" {
  command = plan

  assert {
    condition     = one(aws_lambda_function.site[0].environment).variables == tomap({ ELASTANE_TABLE = "demo" })
    error_message = "With DynamoDB, the function must get ELASTANE_TABLE."
  }
}

run "the_table_has_no_index_by_default" {
  command = plan

  assert {
    condition     = length(aws_dynamodb_table.site[0].global_secondary_index) == 0 && [for a in aws_dynamodb_table.site[0].attribute : a.name] == ["pk", "sk"]
    error_message = "Without dynamodb_indexes, the table has only pk and sk."
  }
}

run "the_table_gets_each_index_and_its_key_attributes" {
  command = plan

  variables {
    dynamodb_indexes = [
      { name = "byEmail", hash_key = "email" },
      { name = "byOwner", hash_key = "owner", range_key = "created", range_key_type = "N" },
      { name = "bySk", hash_key = "sk", range_key = "email" },
    ]
  }

  assert {
    condition = jsonencode({ for i in aws_dynamodb_table.site[0].global_secondary_index : i.name => [i.hash_key, i.range_key, i.projection_type] }) == jsonencode({
      byEmail = ["email", null, "ALL"]
      byOwner = ["owner", "created", "ALL"]
      bySk    = ["sk", "email", "ALL"]
    })
    error_message = "The table must have each index, projecting all attributes."
  }

  assert {
    condition = { for a in aws_dynamodb_table.site[0].attribute : a.name => a.type } == {
      pk      = "S"
      sk      = "S"
      email   = "S"
      owner   = "S"
      created = "N"
    }
    error_message = "The table must define each key attribute once, with its type."
  }
}

# ---------------------------------------------------------------------------
# Outputs

run "outputs_are_null_for_components_that_are_off" {
  command = apply

  variables {
    lambda            = false
    dynamodb          = false
    function_role_arn = null
  }

  assert {
    condition = alltrue([for v in [
      output.function_name, output.function_arn, output.log_group_arn, output.table_name, output.table_arn,
      output.viewer_request_function_name, output.viewer_request_function_arn,
    ] : v == null])
    error_message = "Without Lambda, DynamoDB and the viewer-request function, their outputs must be null."
  }

  assert {
    condition     = output.bucket_name == "demo-123456789012" && output.distribution_arn == "arn:aws:cloudfront::123456789012:distribution/EDIST"
    error_message = "With S3, bucket_name must be <name>-<account id>."
  }

  assert {
    condition = output.certificate_validation_records == [{
      name  = "_abc.demo.example.com."
      type  = "CNAME"
      value = "_xyz.acm-validations.aws."
    }] && output.distribution_domain_name == "d111.cloudfront.net"
    error_message = "The outputs must give the validation CNAMEs and the target of the site CNAME: ${jsonencode(output.certificate_validation_records)}"
  }
}

run "outputs_are_null_without_s3" {
  command = apply

  variables {
    s3 = false
  }

  assert {
    condition     = output.bucket_name == null && output.bucket_arn == null
    error_message = "Without S3, the bucket outputs must be null."
  }

  assert {
    condition     = output.function_arn == "arn:aws:lambda:ap-southeast-6:123456789012:function:demo" && output.table_arn == "arn:aws:dynamodb:ap-southeast-6:123456789012:table/demo"
    error_message = "With Lambda and DynamoDB, their outputs must be set."
  }
}

# ---------------------------------------------------------------------------
# custom_domain phases

run "phase_1_has_no_alias_and_no_validation" {
  command = plan

  assert {
    condition     = length(aws_cloudfront_distribution.site.aliases) == 0 && one(aws_cloudfront_distribution.site.viewer_certificate).cloudfront_default_certificate
    error_message = "With custom_domain = false, the distribution must have no alias and use the default certificate."
  }

  assert {
    condition     = length(aws_acm_certificate_validation.site) == 0
    error_message = "With custom_domain = false, the plan must not wait for the certificate."
  }
}

run "phase_2_serves_the_domain_with_the_site_certificate" {
  command = plan

  variables {
    custom_domain = true
  }

  assert {
    condition     = aws_cloudfront_distribution.site.aliases == toset(["demo.example.com"])
    error_message = "With custom_domain = true, the distribution must serve the domain."
  }

  assert {
    condition = (
      !one(aws_cloudfront_distribution.site.viewer_certificate).cloudfront_default_certificate &&
      one(aws_cloudfront_distribution.site.viewer_certificate).ssl_support_method == "sni-only" &&
      one(aws_cloudfront_distribution.site.viewer_certificate).minimum_protocol_version == "TLSv1.2_2021"
    )
    error_message = "With custom_domain = true, the distribution must use the site certificate, SNI and TLSv1.2_2021."
  }

  assert {
    condition     = length(aws_acm_certificate_validation.site) == 1
    error_message = "With custom_domain = true, the apply must wait until the certificate is issued."
  }
}

# ---------------------------------------------------------------------------
# Input validations

run "rejects_a_site_with_no_origin" {
  command = plan

  variables {
    s3                = false
    lambda            = false
    dynamodb          = false
    function_role_arn = null
  }

  expect_failures = [var.lambda]
}

run "rejects_dynamodb_without_lambda" {
  command = plan

  variables {
    lambda            = false
    function_role_arn = null
  }

  expect_failures = [var.dynamodb]
}

run "rejects_indexes_without_dynamodb" {
  command = plan

  variables {
    dynamodb         = false
    dynamodb_indexes = [{ name = "byEmail", hash_key = "email" }]
  }

  expect_failures = [var.dynamodb_indexes]
}

run "rejects_an_index_that_makes_sk_a_number" {
  command = plan

  variables {
    dynamodb_indexes = [{ name = "bySk", hash_key = "sk", hash_key_type = "N" }]
  }

  expect_failures = [var.dynamodb_indexes]
}

run "rejects_two_types_for_one_attribute" {
  command = plan

  variables {
    dynamodb_indexes = [
      { name = "byA", hash_key = "created", hash_key_type = "N" },
      { name = "byB", hash_key = "owner", range_key = "created" },
    ]
  }

  expect_failures = [var.dynamodb_indexes]
}

run "rejects_a_key_type_other_than_s_or_n" {
  command = plan

  variables {
    dynamodb_indexes = [{ name = "byBlob", hash_key = "blob", hash_key_type = "B" }]
  }

  expect_failures = [var.dynamodb_indexes]
}

run "rejects_a_short_index_name" {
  command = plan

  variables {
    dynamodb_indexes = [{ name = "ab", hash_key = "x" }]
  }

  expect_failures = [var.dynamodb_indexes]
}

run "rejects_an_index_whose_range_key_is_its_hash_key" {
  command = plan

  variables {
    dynamodb_indexes = [{ name = "byX", hash_key = "x", range_key = "x" }]
  }

  expect_failures = [var.dynamodb_indexes]
}

run "rejects_two_indexes_with_one_name" {
  command = plan

  variables {
    dynamodb_indexes = [
      { name = "byA", hash_key = "x" },
      { name = "byA", hash_key = "y" },
    ]
  }

  expect_failures = [var.dynamodb_indexes]
}

run "rejects_lambda_without_a_role" {
  command = plan

  variables {
    function_role_arn = null
  }

  expect_failures = [var.function_role_arn]
}

run "rejects_an_uppercase_name" {
  command = plan

  variables {
    name = "Demo"
  }

  expect_failures = [var.name]
}

run "rejects_a_name_with_a_trailing_dash" {
  command = plan

  variables {
    name = "demo-"
  }

  expect_failures = [var.name]
}

run "rejects_an_empty_name" {
  command = plan

  variables {
    name = ""
  }

  expect_failures = [var.name]
}

run "rejects_a_name_with_a_dot" {
  command = plan

  variables {
    name = "demo.site"
  }

  expect_failures = [var.name]
}

# <name>-123456789012 is 63 characters with a 50-character name.
run "accepts_the_longest_name" {
  command = plan

  variables {
    name = "a2345678901234567890123456789012345678901234567890"
  }
}

run "rejects_a_name_that_makes_the_bucket_name_too_long" {
  command = plan

  variables {
    name = "a23456789012345678901234567890123456789012345678901"
  }

  expect_failures = [data.aws_caller_identity.current]
}

# <name>-viewer-request is 64 characters with a 49-character name.
run "accepts_the_longest_name_with_a_viewer_request_function" {
  command = plan

  variables {
    name                    = "a234567890123456789012345678901234567890123456789"
    viewer_request_function = true
  }
}

run "rejects_a_name_too_long_for_the_viewer_request_function" {
  command = plan

  variables {
    name                    = "a2345678901234567890123456789012345678901234567890"
    viewer_request_function = true
  }

  expect_failures = [var.viewer_request_function]
}

run "rejects_an_uppercase_domain" {
  command = plan

  variables {
    domain = "Demo.example.com"
  }

  expect_failures = [var.domain]
}

run "rejects_a_url_as_domain" {
  command = plan

  variables {
    domain = "https://demo.example.com"
  }

  expect_failures = [var.domain]
}

run "rejects_an_error_page_path_without_a_leading_slash" {
  command = plan

  variables {
    lambda     = false
    dynamodb   = false
    error_page = { path = "404.html", status = 404 }
  }

  expect_failures = [var.error_page]
}

run "rejects_an_error_page_with_a_null_path" {
  command = plan

  variables {
    lambda     = false
    dynamodb   = false
    error_page = { path = null, status = 404 }
  }

  expect_failures = [var.error_page]
}

run "rejects_an_error_page_status_other_than_404_or_200" {
  command = plan

  variables {
    lambda     = false
    dynamodb   = false
    error_page = { path = "/404.html", status = 403 }
  }

  expect_failures = [var.error_page]
}

run "rejects_an_error_page_with_lambda" {
  command = plan

  variables {
    error_page = { path = "/404.html", status = 404 }
  }

  expect_failures = [var.error_page]
}
