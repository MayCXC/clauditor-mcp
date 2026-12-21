class ClauditorMcp < Formula
  desc "MCP server for inspecting and messaging live Claude Code sessions"
  homepage "https://github.com/MayCXC/clauditor-mcp"
  version "0.1.2"
  license "BSD-3-Clause"

  on_macos do
    if Hardware::CPU.arm?
      url "https://github.com/MayCXC/clauditor-mcp/releases/download/v#{version}/clauditor-mcp-darwin-arm64"
      sha256 "a53034a98fd581d62e0113e28589017f33a8156c0d540e74777d519e8a441cd8"
    else
      url "https://github.com/MayCXC/clauditor-mcp/releases/download/v#{version}/clauditor-mcp-darwin-x64"
      sha256 "07ad19957d5c6b7b2ef894638550792045b80294f29770a09ceb5ca5e06b3f07"
    end
  end

  on_linux do
    if Hardware::CPU.arm?
      url "https://github.com/MayCXC/clauditor-mcp/releases/download/v#{version}/clauditor-mcp-linux-arm64"
      sha256 "f0809bcfdaaf778c8d888634cdbba1334bc4428c6bffbee398ed3fb411f7b3c4"
    else
      url "https://github.com/MayCXC/clauditor-mcp/releases/download/v#{version}/clauditor-mcp-linux-x64"
      sha256 "3b595c9b19d1704598855726162780ad0168f86bf2f935aeb4dce2bb3a2e295d"
    end
  end

  def install
    bin.install Dir["clauditor-mcp*"].first => "clauditor-mcp"
  end

  test do
    assert_match "clauditor-mcp", shell_output("#{bin}/clauditor-mcp --help")
  end
end
