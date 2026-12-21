class ClauditorMcp < Formula
  desc "MCP server for inspecting and messaging live Claude Code sessions"
  homepage "https://github.com/MayCXC/clauditor-mcp"
  version "0.1.0"
  license "BSD-3-Clause"

  on_macos do
    if Hardware::CPU.arm?
      url "https://github.com/MayCXC/clauditor-mcp/releases/download/v#{version}/clauditor-mcp-darwin-arm64"
      sha256 "09dc607dfc3e3b12b849a1648bf21a9d713ff31c73236c14cf3e004511cf0fef"
    else
      url "https://github.com/MayCXC/clauditor-mcp/releases/download/v#{version}/clauditor-mcp-darwin-x64"
      sha256 "d7d24d6d22ec2be3164104fc77af8f45d9d800b21753e027dc423382cd0aee15"
    end
  end

  on_linux do
    if Hardware::CPU.arm?
      url "https://github.com/MayCXC/clauditor-mcp/releases/download/v#{version}/clauditor-mcp-linux-arm64"
      sha256 "20a0dd48a7f0b12b6768142520e266ed8d8658683022dc5f2f88c968cd2d84c0"
    else
      url "https://github.com/MayCXC/clauditor-mcp/releases/download/v#{version}/clauditor-mcp-linux-x64"
      sha256 "82fa3000a093d128f3162283e31c73a3b364e83a6d3e7fb442f5a72beb41e891"
    end
  end

  def install
    bin.install Dir["clauditor-mcp*"].first => "clauditor-mcp"
  end

  test do
    assert_match "clauditor-mcp", shell_output("#{bin}/clauditor-mcp --help")
  end
end
