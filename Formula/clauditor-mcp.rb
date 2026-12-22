class ClauditorMcp < Formula
  desc "MCP server for inspecting and messaging live Claude Code sessions"
  homepage "https://github.com/MayCXC/clauditor-mcp"
  version "0.1.3"
  license "BSD-3-Clause"

  on_macos do
    if Hardware::CPU.arm?
      url "https://github.com/MayCXC/clauditor-mcp/releases/download/v#{version}/clauditor-mcp-darwin-arm64"
      sha256 "d1e6edba9f454e2babdccb80c64b154055811756b4ad204f621ef32babec7bf9"
    else
      url "https://github.com/MayCXC/clauditor-mcp/releases/download/v#{version}/clauditor-mcp-darwin-x64"
      sha256 "d0b9d0aa7db306d258e64388d874278a0e83defdbe20fafa057d410af7ad7596"
    end
  end

  on_linux do
    if Hardware::CPU.arm?
      url "https://github.com/MayCXC/clauditor-mcp/releases/download/v#{version}/clauditor-mcp-linux-arm64"
      sha256 "5f7a98835eec34ea6a2ea53157b7f44a6268eae612354966afdf827c5b6ebca7"
    else
      url "https://github.com/MayCXC/clauditor-mcp/releases/download/v#{version}/clauditor-mcp-linux-x64"
      sha256 "3ab7b80f25dd2945a15cc159feec9f01e66067059a38499ac85ebdf81ced273d"
    end
  end

  def install
    bin.install Dir["clauditor-mcp*"].first => "clauditor-mcp"
  end

  test do
    assert_match "clauditor-mcp", shell_output("#{bin}/clauditor-mcp --help")
  end
end
