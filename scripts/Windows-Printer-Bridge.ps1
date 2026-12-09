$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
Add-Type -AssemblyName System.Drawing

$script:ReceiptFontCollection = New-Object System.Drawing.Text.PrivateFontCollection
$script:ReceiptFontFamily = $null
$scriptDirectory = Split-Path -Parent $MyInvocation.MyCommand.Path
$fontDirectories = @(
  (Join-Path $scriptDirectory 'fonts'),
  (Join-Path $scriptDirectory '..\public\fonts\roboto')
)
foreach ($fontDirectory in $fontDirectories) {
  $regularFontPath = Join-Path $fontDirectory 'Roboto-Regular.ttf'
  $boldFontPath = Join-Path $fontDirectory 'Roboto-Bold.ttf'
  if ((Test-Path -LiteralPath $regularFontPath -PathType Leaf) -and (Test-Path -LiteralPath $boldFontPath -PathType Leaf)) {
    try {
      $script:ReceiptFontCollection.AddFontFile($regularFontPath)
      $script:ReceiptFontCollection.AddFontFile($boldFontPath)
      $script:ReceiptFontFamily = $script:ReceiptFontCollection.Families | Where-Object { $_.Name -eq 'Roboto' } | Select-Object -First 1
      if ($script:ReceiptFontFamily) { break }
    } catch {
      $script:ReceiptFontFamily = $null
    }
  }
}

function Write-Result([hashtable] $Value) {
  [Console]::Out.WriteLine(($Value | ConvertTo-Json -Compress -Depth 10))
  [Console]::Out.Flush()
}

function Get-PrinterInfo {
  $defaultName = $null
  try { $defaultName = (Get-CimInstance Win32_Printer | Where-Object { $_.Default } | Select-Object -First 1 -ExpandProperty Name) } catch {}
  $printers = @()
  foreach ($printer in @(Get-Printer | Sort-Object Name)) {
    $settings = New-Object System.Drawing.Printing.PrinterSettings
    $settings.PrinterName = $printer.Name
    $settings.DefaultPageSettings.Landscape = $false
    $defaultPaperName = $null
    $allSizes = @()
    $sizes = @()
    if ($settings.IsValid) {
      try { $defaultPaperName = $settings.DefaultPageSettings.PaperSize.PaperName } catch {}
      foreach ($paper in $settings.PaperSizes) {
        $widthMm = [Math]::Round($paper.Width * 0.254, 1)
        $heightMm = [Math]::Round($paper.Height * 0.254, 1)
        $printableWidthMm = $widthMm
        $printableXmm = $null
        $printableYmm = $null
        $printableHeightMm = $null
        try {
          $settings.DefaultPageSettings.Landscape = $false
          $settings.DefaultPageSettings.PaperSize = $paper
          $settings.DefaultPageSettings.Landscape = $false
          $printableArea = $settings.DefaultPageSettings.PrintableArea
          $reportedWidth = [double]$printableArea.Width * 0.254
          $reportedX = [double]$printableArea.X * 0.254
          $reportedY = [double]$printableArea.Y * 0.254
          $reportedHeight = [double]$printableArea.Height * 0.254
          if ($reportedWidth -gt 0 -and $reportedWidth -le $widthMm) { $printableWidthMm = [Math]::Round($reportedWidth, 1) }
          if ($reportedX -ge 0 -and ($reportedX + $printableWidthMm) -le ($widthMm + 0.1)) { $printableXmm = [Math]::Round($reportedX, 1) }
          if ($reportedY -ge 0 -and $reportedY -le $heightMm) { $printableYmm = [Math]::Round($reportedY, 1) }
          if ($reportedHeight -gt 0 -and ($reportedY + $reportedHeight) -le ($heightMm + 0.1)) { $printableHeightMm = [Math]::Round($reportedHeight, 1) }
        } catch {}
        $paperInfo = [pscustomobject]@{
          name = [string]$paper.PaperName
          widthMm = $widthMm
          printableWidthMm = $printableWidthMm
          printableXmm = $printableXmm
          printableYmm = $printableYmm
          printableHeightMm = $printableHeightMm
          heightMm = $heightMm
          width = [int]$paper.Width
        }
        $allSizes += $paperInfo
        $namedAsRoll = $paper.PaperName -match '(?i)receipt|roll|58\s*mm|58\s*\(\s*\d+\s*\)|80\s*mm|thermal|struk'
        $commonRollWidth = ($widthMm -ge 54 -and $widthMm -le 62) -or ($widthMm -ge 76 -and $widthMm -le 84)
        $looksLikeRoll = $namedAsRoll -or ($commonRollWidth -and $heightMm -ge 150)
        if ($looksLikeRoll) {
          $sizes += $paperInfo
        }
      }
    }
    $recommended = $null
    if ($sizes.Count -gt 0) {
      $recommended = $sizes | Where-Object { $_.name -eq $defaultPaperName } | Select-Object -First 1
      if (-not $recommended -and $sizes.Count -eq 1) { $recommended = $sizes[0] }
      if (-not $recommended) { $recommended = $sizes | Sort-Object width -Descending | Select-Object -First 1 }
    }
    $printers += [pscustomobject]@{
      name = [string]$printer.Name
      driver = [string]$printer.DriverName
      status = [string]$printer.PrinterStatus
      isDefault = ([string]$printer.Name -eq [string]$defaultName)
      defaultPaperName = [string]$defaultPaperName
      paperSizes = @($allSizes)
      receiptPaperSizes = @($sizes)
      recommendedPaper = $recommended
    }
  }
  return @{ status = 'ok'; defaultPrinter = $defaultName; printers = @($printers) }
}

function Add-ReceiptLine {
  param([System.Collections.Generic.List[object]]$Lines, [string]$Text, [string]$Align = 'left', [bool]$Bold = $false, [string]$RightText = $null, [double]$FontSize = 0)
  $line = @{ text = $Text; align = $Align; bold = $Bold }
  if ($null -ne $RightText) { $line.rightText = $RightText }
  if ($FontSize -gt 0) { $line.fontSize = $FontSize }
  $Lines.Add($line)
}

function Add-WrappedLine {
  param([System.Collections.Generic.List[object]]$Lines, [string]$Text, [int]$Columns, [string]$Align = 'left', [bool]$Bold = $false, [double]$FontSize = 0, [double]$BaseFontSize = 0)
  if ([string]::IsNullOrWhiteSpace($Text)) { return }
  $lineColumns = $Columns
  if ($FontSize -gt 0 -and $BaseFontSize -gt 0) { $lineColumns = [Math]::Max(8, [int][Math]::Floor($Columns * $BaseFontSize / $FontSize)) }
  $remaining = $Text.Trim()
  while ($remaining.Length -gt $lineColumns) {
    $cut = $remaining.LastIndexOf(' ', [Math]::Min($lineColumns, $remaining.Length - 1))
    if ($cut -lt 1) { $cut = $lineColumns }
    Add-ReceiptLine -Lines $Lines -Text $remaining.Substring(0, $cut).TrimEnd() -Align $Align -Bold $Bold -FontSize $FontSize
    $remaining = $remaining.Substring($cut).TrimStart()
  }
  Add-ReceiptLine -Lines $Lines -Text $remaining -Align $Align -Bold $Bold -FontSize $FontSize
}

function Format-Rupiah([double]$Value) {
  return 'Rp ' + [Math]::Round($Value).ToString('N0', [Globalization.CultureInfo]::GetCultureInfo('id-ID'))
}

function Format-PaymentMethod([string]$Value) {
  if ([string]::IsNullOrWhiteSpace($Value)) { return 'Cash' }
  $trimmed = $Value.Trim()
  return $trimmed.Substring(0, 1).ToUpperInvariant() + $trimmed.Substring(1).ToLowerInvariant()
}

function Add-PairLine {
  param([System.Collections.Generic.List[object]]$Lines, [string]$Label, [string]$Value, [int]$Columns, [bool]$Bold = $false)
  if ($Label.Length + $Value.Length + 1 -le $Columns) {
    Add-ReceiptLine -Lines $Lines -Text ($Label + (' ' * ($Columns - $Label.Length - $Value.Length)) + $Value) -Bold $Bold
  } else {
    Add-WrappedLine -Lines $Lines -Text $Label -Columns $Columns -Bold $Bold
    Add-ReceiptLine -Lines $Lines -Text $Value -Align 'right' -Bold $Bold
  }
}

function Add-FajarPairLine {
  param([System.Collections.Generic.List[object]]$Lines, [string]$Label, [string]$Value, [int]$Columns, [bool]$Bold = $False, [double]$FontSize = 0, [double]$BaseFontSize = 0)
  $halfColumns = [Math]::Floor($Columns / 2)
  if ($Label.Length -le $halfColumns -and $Value.Length -le $halfColumns) {
    Add-ReceiptLine -Lines $Lines -Text $Label -RightText $Value -Bold $Bold -FontSize $FontSize
  } else {
    Add-WrappedLine -Lines $Lines -Text $Label -Columns $Columns -Bold $Bold -FontSize $FontSize -BaseFontSize $BaseFontSize
    Add-ReceiptLine -Lines $Lines -Text $Value -Align 'right' -Bold $Bold -FontSize $FontSize
  }
}

function Get-ReceiptLineHeightMm($Line, [double]$DefaultFontSize, [bool]$FajarFormat) {
  if ($Line.heightMm -and [double]$Line.heightMm -gt 0) { return [double]$Line.heightMm }
  $lineSize = if ($Line.fontSize) { [double]$Line.fontSize } else { $DefaultFontSize }
  if ($FajarFormat -and [string]$Line.text -eq 'bit.ly/portal-kasir-rsi') {
    return [Math]::Max(3.6, $lineSize * 0.42)
  }
  return [Math]::Max(4.2, $lineSize * 0.48)
}

function New-ReceiptFont([single]$Size, [System.Drawing.FontStyle]$Style) {
  if ($script:ReceiptFontFamily) {
    return [System.Drawing.Font]::new($script:ReceiptFontFamily, $Size, $Style, [System.Drawing.GraphicsUnit]::Point)
  }
  return [System.Drawing.Font]::new('Arial', $Size, $Style, [System.Drawing.GraphicsUnit]::Point)
}

function Print-Receipt($InputData) {
  $printerName = [string]$InputData.printerName
  $paperName = [string]$InputData.paperSizeName
  $receipt = $InputData.receipt
  $store = $InputData.store
  $settings = New-Object System.Drawing.Printing.PrinterSettings
  $settings.PrinterName = $printerName
  if (-not $settings.IsValid) { throw "Printer '$printerName' tidak tersedia di Windows." }
  $paper = $settings.PaperSizes | Where-Object { $_.PaperName -eq $paperName } | Select-Object -First 1
  if (-not $paper) { throw "Ukuran struk '$paperName' tidak lagi dilaporkan oleh driver printer. Muat ulang daftar printer." }

  $settings.DefaultPageSettings.PaperSize = $paper
  $settings.DefaultPageSettings.Landscape = $false
  $printerPrintableArea = $settings.DefaultPageSettings.PrintableArea
  $fajarFormat = [string]$InputData.receiptFormat -eq 'FAJAR_CLIENT'
  $paperWidth = [int]$paper.Width
  $paperWidthMm = [Math]::Round($paperWidth * 0.254, 1)
  $paperHeightMm = [Math]::Round([int]$paper.Height * 0.254, 1)
  $fontSize = if ($fajarFormat) { if ($paperWidthMm -le 62) { 8.5 } else { 10.5 } } elseif ($paperWidthMm -le 62) { 8.0 } else { 9.0 }
  $fontFamily = if ($script:ReceiptFontFamily) { 'Roboto' } else { 'Arial' }
  $marginMm = 3.0
  $marginPoints = $marginMm * 72 / 25.4
  $printableWidthPoints = [double]$paperWidth * 0.72
  if ([double]$printerPrintableArea.Width -gt 0) {
    $printableWidthPoints = [Math]::Min($printableWidthPoints, [double]$printerPrintableArea.Width * 0.72)
  }
  $printablePoints = $printableWidthPoints - ($marginPoints * 2)
  $columns = [Math]::Max(8, [int][Math]::Floor($printablePoints / ($fontSize * 0.60)))
  $lines = New-Object 'System.Collections.Generic.List[object]'
  $culture = [Globalization.CultureInfo]::GetCultureInfo('id-ID')
  $receiptInstant = $null
  try { $receiptInstant = [DateTimeOffset]::Parse([string]$receipt.createdAt, $culture) } catch {}
  $jakartaReceiptTime = $null
  if ($fajarFormat -and $receiptInstant) {
    $jakartaZone = [TimeZoneInfo]::FindSystemTimeZoneById('SE Asia Standard Time')
    $jakartaReceiptTime = [TimeZoneInfo]::ConvertTime($receiptInstant, $jakartaZone)
  }
  $dateText = if ($fajarFormat -and $jakartaReceiptTime) { $jakartaReceiptTime.ToString('yyyy-MM-dd', $culture) } else { try { ([DateTime]::Parse([string]$receipt.createdAt)).ToString($(if ($fajarFormat) { 'yyyy-MM-dd' } else { 'dd MMM yyyy, HH.mm' }), $culture) } catch { [string]$receipt.createdAt } }
  $dash = '-' * $columns

  $storeName = if ($fajarFormat) { 'Toko Fajar' } else { [string]$store.name }
  if ($fajarFormat) {
    Add-WrappedLine -Lines $lines -Text $storeName -Columns $columns -Align 'center' -Bold $true -FontSize ($fontSize + 4) -BaseFontSize $fontSize
    Add-WrappedLine -Lines $lines -Text 'M737+XG5, Panyingkiran Kidul, Kec. Cantigi, Kabupaten Indramayu, Jawa Barat 45258, Indonesia' -Columns $columns -Align 'center' -FontSize ([Math]::Max(8, $fontSize - 1)) -BaseFontSize $fontSize
    Add-WrappedLine -Lines $lines -Text '+62 823 93495020' -Columns $columns -Align 'center' -FontSize ([Math]::Max(8, $fontSize - 1)) -BaseFontSize $fontSize
  } else {
    Add-WrappedLine -Lines $lines -Text $storeName -Columns $columns -Align 'center' -Bold $true
    if ($store.address) { Add-WrappedLine -Lines $lines -Text ([string]$store.address) -Columns $columns -Align 'center' }
    if ($store.phone) { Add-WrappedLine -Lines $lines -Text ([string]$store.phone) -Columns $columns -Align 'center' }
  }
  Add-ReceiptLine -Lines $lines -Text $dash
  if ($fajarFormat) {
    $cashierName = if ($receipt.cashier -and $receipt.cashier.name) { [string]$receipt.cashier.name } else { '' }
    if ($cashierName -and $dateText.Length + $cashierName.Length + 1 -le $columns) {
      Add-FajarPairLine -Lines $lines -Label $dateText -Value $cashierName -Columns $columns -FontSize $fontSize -BaseFontSize $fontSize
    } else {
      Add-WrappedLine -Lines $lines -Text $dateText -Columns $columns
      if ($cashierName) { Add-WrappedLine -Lines $lines -Text $cashierName -Columns $columns -Align 'right' }
    }
    $timeText = if ($jakartaReceiptTime) { $jakartaReceiptTime.ToString('HH:mm:ss', $culture) } else { try { ([DateTime]::Parse([string]$receipt.createdAt)).ToString('HH:mm:ss', $culture) } catch { '' } }
    if ($timeText) { Add-WrappedLine -Lines $lines -Text $timeText -Columns $columns }
    Add-WrappedLine -Lines $lines -Text ("No." + [string]$receipt.receiptId) -Columns $columns
  } else {
    Add-WrappedLine -Lines $lines -Text ([string]$receipt.receiptId) -Columns $columns -Bold $true
    Add-WrappedLine -Lines $lines -Text $dateText -Columns $columns
    if ($receipt.cashier.name) { Add-WrappedLine -Lines $lines -Text ("Kasir: " + [string]$receipt.cashier.name) -Columns $columns }
  }
  Add-ReceiptLine -Lines $lines -Text $dash

  foreach ($item in $receipt.items) {
    $name = [string]$item.product.name
    if ($item.unitName) { $name += " ($($item.unitName))" }
    if ($fajarFormat) { Add-WrappedLine -Lines $lines -Text $name -Columns $columns -Bold $true -FontSize ($fontSize + 0.5) -BaseFontSize $fontSize }
    else { Add-WrappedLine -Lines $lines -Text $name -Columns $columns -Bold $true }
    $quantity = [double]$item.quantity
    $unitPrice = if ($quantity -ne 0) { [double]$item.subtotal / $quantity } else { 0 }
    $unitPriceText = if ($fajarFormat) { [Math]::Round($unitPrice).ToString('N0', [Globalization.CultureInfo]::GetCultureInfo('en-US')) } else { Format-Rupiah $unitPrice }
    $left = ('{0} x {1}' -f $quantity.ToString('0.##', $culture), $unitPriceText)
    $right = Format-Rupiah ([double]$item.subtotal)
    if ($fajarFormat) { Add-FajarPairLine -Lines $lines -Label $left -Value $right -Columns $columns -FontSize $fontSize -BaseFontSize $fontSize }
    elseif ($left.Length + $right.Length + 1 -le $columns) {
      Add-ReceiptLine -Lines $lines -Text ($left + (' ' * ($columns - $left.Length - $right.Length)) + $right)
    } else {
      Add-WrappedLine -Lines $lines -Text $left -Columns $columns
      Add-ReceiptLine -Lines $lines -Text $right -Align 'right'
    }
  }

  Add-ReceiptLine -Lines $lines -Text $dash
  if ($fajarFormat) {
    $receiptPayments = @()
    if ($null -ne $receipt.payments) {
      $receiptPayments = @($receipt.payments | Where-Object { $null -ne $_ })
    }
    $paymentMethod = if ($receiptPayments.Count -gt 0) { [string]$receiptPayments[0].method } else { [string]$receipt.paymentMethod }
    Add-FajarPairLine -Lines $lines -Label 'Total' -Value (Format-Rupiah ([double]$receipt.total)) -Columns $columns -FontSize ($fontSize + 0.5) -BaseFontSize $fontSize
    Add-FajarPairLine -Lines $lines -Label ("Bayar (" + (Format-PaymentMethod $paymentMethod) + ")") -Value (Format-Rupiah ([double]$receipt.amountPaid)) -Columns $columns -FontSize ($fontSize + 0.5) -BaseFontSize $fontSize
    Add-FajarPairLine -Lines $lines -Label 'Kembali' -Value (Format-Rupiah ([double]$receipt.changeDue)) -Columns $columns -FontSize ($fontSize + 0.5) -BaseFontSize $fontSize
    Add-ReceiptLine -Lines $lines -Text '' -FontSize ($fontSize + 2)
    Add-WrappedLine -Lines $lines -Text 'Link Kritik dan Saran' -Columns $columns -Align 'center' -FontSize $fontSize -BaseFontSize $fontSize
    Add-WrappedLine -Lines $lines -Text 'bit.ly/portal-kasir-rsi' -Columns $columns -Align 'center' -FontSize $fontSize -BaseFontSize $fontSize
  } else {
    Add-PairLine -Lines $lines -Label 'Subtotal' -Value (Format-Rupiah ([double]$receipt.subtotal)) -Columns $columns
    if ([double]$receipt.discount -gt 0) { Add-PairLine -Lines $lines -Label 'Diskon' -Value ('-' + (Format-Rupiah ([double]$receipt.discount))) -Columns $columns }
    Add-PairLine -Lines $lines -Label 'Pajak' -Value (Format-Rupiah ([double]$receipt.tax)) -Columns $columns
    Add-ReceiptLine -Lines $lines -Text $dash
    Add-PairLine -Lines $lines -Label 'TOTAL' -Value (Format-Rupiah ([double]$receipt.total)) -Columns $columns -Bold $true
    Add-ReceiptLine -Lines $lines -Text $dash
    $payments = @()
    if ($null -ne $receipt.payments) {
      $payments = @($receipt.payments | Where-Object { $null -ne $_ })
    }
    if ($payments.Count -eq 0) { $payments = @(@{ method = $receipt.paymentMethod; amount = $receipt.amountPaid }) }
    foreach ($payment in $payments) { Add-PairLine -Lines $lines -Label ([string]$payment.method) -Value (Format-Rupiah ([double]$payment.amount)) -Columns $columns }
    Add-PairLine -Lines $lines -Label 'Bayar' -Value (Format-Rupiah ([double]$receipt.amountPaid)) -Columns $columns -Bold $true
    Add-PairLine -Lines $lines -Label 'Kembali' -Value (Format-Rupiah ([double]$receipt.changeDue)) -Columns $columns
    Add-ReceiptLine -Lines $lines -Text $dash
    Add-WrappedLine -Lines $lines -Text 'Terima Kasih!' -Columns $columns -Align 'center' -Bold $true
    Add-WrappedLine -Lines $lines -Text 'Barang yang sudah dibeli' -Columns $columns -Align 'center'
    Add-WrappedLine -Lines $lines -Text 'tidak dapat dikembalikan' -Columns $columns -Align 'center'
  }

  $layout = $InputData.layout
  if ($layout -and $layout.lines -and @($layout.lines).Count -gt 0) {
    $lines.Clear()
    foreach ($printLine in $layout.lines) {
      $line = @{
        text = [string]$printLine.text
        align = if ($printLine.align) { [string]$printLine.align } else { 'left' }
        bold = [bool]$printLine.bold
        fontSize = if ($printLine.size) { [double]$printLine.size } else { [double]$fontSize }
        heightMm = [double]$printLine.heightMm
        divider = [bool]$printLine.divider
      }
      if ($null -ne $printLine.rightText) { $line.rightText = [string]$printLine.rightText }
      $lines.Add($line)
    }
  }

  $contentLinesHeightMm = 0.0
  foreach ($line in $lines) {
    $contentLinesHeightMm += (Get-ReceiptLineHeightMm -Line $line -DefaultFontSize $fontSize -FajarFormat $fajarFormat)
  }
  $isThermalRoll = ($paperWidthMm -le 100 -and $paperHeightMm -ge 100) -or ($paperName -match '(?i)receipt|roll|thermal|struk')
  $topUnprintableMm = [Math]::Max(0, [double]$printerPrintableArea.Y * 0.254)
  $bottomUnprintableMm = [Math]::Max(0, ($paper.Height - ($printerPrintableArea.Y + $printerPrintableArea.Height)) * 0.254)
  # Keep only a small cut gap after the last row; driver roll maxima are not receipt lengths.
  $pagePaddingMm = if ($layout -and $layout.paddingTopMm) { [double]$layout.paddingTopMm } elseif ($fajarFormat) { 3.0 } else { 9.0 }
  $cutGapMm = 3.0
  $minimumPageHeightMm = if ($isThermalRoll) { 30.0 } elseif ($fajarFormat) { 50.0 } else { 45.0 }
  $contentHeightMm = $topUnprintableMm + $pagePaddingMm + $contentLinesHeightMm + $cutGapMm + $bottomUnprintableMm
  if ($layout -and [double]$layout.paperHeightMm -gt 0) { $contentHeightMm = [double]$layout.paperHeightMm }
  $requestedPaperHeightMm = [double]$InputData.paperHeightMm
  if (-not $isThermalRoll) {
    $fixedPaperHeightMm = if ($requestedPaperHeightMm -ge 50 -and $requestedPaperHeightMm -lt 1000) { $requestedPaperHeightMm } else { $paperHeightMm }
    if ($fixedPaperHeightMm -ge 50 -and $fixedPaperHeightMm -lt 1000) {
      $contentHeightMm = [Math]::Max($contentHeightMm, $fixedPaperHeightMm)
    }
  }
  $height = [Math]::Max([int][Math]::Ceiling($minimumPageHeightMm / 0.254), [int][Math]::Ceiling($contentHeightMm / 0.254))
  $customPaper = [System.Drawing.Printing.PaperSize]::new($paperName, $paperWidth, $height)
  $document = New-Object System.Drawing.Printing.PrintDocument
  $document.DocumentName = "Struk $($receipt.receiptId)"
  $document.PrinterSettings = $settings
  $document.DefaultPageSettings.PaperSize = $customPaper
  $document.DefaultPageSettings.Landscape = $false
  $document.DefaultPageSettings.Margins = [System.Drawing.Printing.Margins]::new(0, 0, 0, 0)
  $document.OriginAtMargins = $false
  $document.PrintController = New-Object System.Drawing.Printing.StandardPrintController
  $document.add_PrintPage({
    param($sender, $eventArgs)
    $graphics = $eventArgs.Graphics
    $pageSettings = $eventArgs.PageSettings
    $printableArea = $pageSettings.PrintableArea
    $hardMarginXPoints = [double]$pageSettings.HardMarginX * 0.72
    $hardMarginYPoints = [double]$pageSettings.HardMarginY * 0.72
    $graphics.PageUnit = [System.Drawing.GraphicsUnit]::Point
    $graphics.TranslateTransform(-$hardMarginXPoints, -$hardMarginYPoints)
    $graphics.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::AntiAliasGridFit
    if ($layout -and $layout.paddingLeftMm -and $layout.paddingRightMm) {
      # Intersect the preview's safe area with the actual printable bounds of
      # this print job. Different thermal drivers can report a wider area in
      # the printer list than the custom roll page can really print.
      $pointsPerMm = 72 / 25.4
      $paperWidthPoints = [double]$paperWidth * 0.72
      $paperHeightPoints = [double]$height * 0.72
      $printableLeftPoints = [double]$printableArea.X * 0.72
      $printableRightPoints = ([double]$printableArea.X + [double]$printableArea.Width) * 0.72
      $printableTopPoints = [double]$printableArea.Y * 0.72
      $printableBottomPoints = ([double]$printableArea.Y + [double]$printableArea.Height) * 0.72
      $safeLeftPoints = [Math]::Max(([double]$layout.paddingLeftMm * $pointsPerMm), ($printableLeftPoints + $marginPoints))
      $safeRightPoints = [Math]::Min(($paperWidthPoints - ([double]$layout.paddingRightMm * $pointsPerMm)), ($printableRightPoints - $marginPoints))
      $safeTopPoints = [Math]::Max(([double]$layout.paddingTopMm * $pointsPerMm), ($printableTopPoints + $marginPoints))
      $safeBottomPoints = [Math]::Min(($paperHeightPoints - ([double]$layout.paddingBottomMm * $pointsPerMm)), ($printableBottomPoints - $marginPoints))
      $left = $safeLeftPoints + $hardMarginXPoints
      $width = $safeRightPoints - $safeLeftPoints
      $y = $safeTopPoints + $hardMarginYPoints
      if ($width -lt 36) { throw 'Area cetak printer terlalu sempit setelah batas aman driver diterapkan.' }
    } else {
      $left = [double]$printableArea.X * 0.72 + $marginPoints
      $width = [double]$printableArea.Width * 0.72 - ($marginPoints * 2)
      if ($width -le 0) {
        $left = $marginPoints
        $width = ($paperWidth * 0.72) - ($marginPoints * 2)
      }
      $y = ([double]$printableArea.Y * 0.72) + ($pagePaddingMm * 72 / 25.4)
    }
    foreach ($line in $lines) {
      $lineSize = if ($line.fontSize) { [single]$line.fontSize } else { [single]$fontSize }
      $lineHeightMm = Get-ReceiptLineHeightMm -Line $line -DefaultFontSize $fontSize -FajarFormat $fajarFormat
      $lineHeight = $lineHeightMm * 72 / 25.4
      $fontStyle = if ($line.bold) { [System.Drawing.FontStyle]::Bold } else { [System.Drawing.FontStyle]::Regular }
      $font = New-ReceiptFont -Size $lineSize -Style $fontStyle
      $measuredTextWidth = $graphics.MeasureString([string]$line.text, $font).Width
      $measuredRightWidth = if ($null -ne $line.rightText) { $graphics.MeasureString([string]$line.rightText, $font).Width } else { 0 }
      $measuredRowWidth = if ($null -ne $line.rightText) { $measuredTextWidth + $measuredRightWidth + 8 } else { $measuredTextWidth }
      if ($measuredRowWidth -gt $width -and $measuredRowWidth -gt 0) {
        # Drivers can report a usable width that differs slightly from the
        # actual GDI drawing surface. Fit the row to the measured surface so
        # its final glyphs do not run past the printable edge.
        $fittedSize = [Math]::Max(4.5, [Math]::Min($lineSize, $lineSize * ($width / $measuredRowWidth)))
        if ($fittedSize -lt $lineSize) {
          $font.Dispose()
          $lineSize = [single]$fittedSize
          $font = New-ReceiptFont -Size $lineSize -Style $fontStyle
        }
      }
      $format = [System.Drawing.StringFormat]::new()
      $format.FormatFlags = [System.Drawing.StringFormatFlags]::NoWrap
      $format.Trimming = [System.Drawing.StringTrimming]::None
      switch ($line.align) {
        'center' { $format.Alignment = [System.Drawing.StringAlignment]::Center }
        'right' { $format.Alignment = [System.Drawing.StringAlignment]::Far }
        default { $format.Alignment = [System.Drawing.StringAlignment]::Near }
      }
      $rectHeight = if ($fajarFormat) { $lineHeight } else { $lineHeight + 1 }
      $rect = [System.Drawing.RectangleF]::new($left, $y, $width, $rectHeight)
      if ($line.divider) {
        $pen = [System.Drawing.Pen]::new([System.Drawing.Color]::Black, 0.45)
        $pen.DashStyle = [System.Drawing.Drawing2D.DashStyle]::Dash
        $dividerY = [single]($y + ($lineHeight / 2))
        $graphics.DrawLine($pen, [single]$left, $dividerY, [single]($left + $width), $dividerY)
        $pen.Dispose()
      } elseif ($null -ne $line.rightText) {
        $rightSize = $graphics.MeasureString([string]$line.rightText, $font).Width
        $leftRect = [System.Drawing.RectangleF]::new($left, $y, [Math]::Max(1, $width - $rightSize - 8), $rectHeight)
        $rightRect = [System.Drawing.RectangleF]::new(($left + $width - $rightSize - 4), $y, ($rightSize + 2), $rectHeight)
        $rightFormat = [System.Drawing.StringFormat]::new()
        $rightFormat.FormatFlags = [System.Drawing.StringFormatFlags]::NoWrap
        $rightFormat.Trimming = [System.Drawing.StringTrimming]::None
        $rightFormat.Alignment = [System.Drawing.StringAlignment]::Far
        $graphics.DrawString([string]$line.text, $font, [System.Drawing.Brushes]::Black, $leftRect, $format)
        $graphics.DrawString([string]$line.rightText, $font, [System.Drawing.Brushes]::Black, $rightRect, $rightFormat)
        $rightFormat.Dispose()
      } else {
        $graphics.DrawString([string]$line.text, $font, [System.Drawing.Brushes]::Black, $rect, $format)
      }
      $y += $lineHeight
      $format.Dispose()
      $font.Dispose()
    }
    $eventArgs.HasMorePages = $false
  }.GetNewClosure())
  $document.Print()
  return @{ status = 'printed'; printer = $printerName; paper = $paperName; paperWidthMm = $paperWidthMm; receiptHeightMm = [Math]::Round($height * 0.254, 1) }
}

try {
  $inputData = [Console]::In.ReadToEnd() | ConvertFrom-Json
  if ($inputData.action -eq 'list') { Write-Result (Get-PrinterInfo); exit 0 }
  if ($inputData.action -eq 'print') { Write-Result (Print-Receipt $inputData); exit 0 }
  throw 'Aksi printer tidak dikenal.'
} catch {
  Write-Result @{ status = 'error'; message = $_.Exception.Message }
  exit 1
}
