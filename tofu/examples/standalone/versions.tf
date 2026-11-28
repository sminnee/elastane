terraform {
  required_version = ">= 1.9"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = ">= 6.28, < 7.0"
    }
  }
}

provider "aws" {
  region = var.region
}

# CloudFront needs its certificate in us-east-1.
provider "aws" {
  alias  = "us_east_1"
  region = "us-east-1"
}
