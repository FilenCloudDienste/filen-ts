Attribute VB_Name = "ConformanceRecorder"
Option Explicit

' Records the macro conformance suite in Office. record.ts writes the modules that
' call these procedures; import this module with them into one workbook per batch and run RecordConformance.
'
' Debug.Print output cannot be read back in VBA, so each snippet prints with Print # to a scratch file (Print # formats
' exactly as Debug.Print does), and ConformanceEnd appends what it printed to the recording as one JSON line.

Public ConformanceOut As Integer

Private recordingFile As Integer
Private scratchPath As String

Public Sub ConformanceStart(ByVal recordingPath As String, ByVal fingerprint As String, ByVal batch As Long)
    scratchPath = recordingPath & ".scratch"
    recordingFile = FreeFile
    Open recordingPath For Output As #recordingFile
    Print #recordingFile, "{""fingerprint"":" & JsonText(fingerprint) & ",""batch"":" & batch & "}"
End Sub

Public Sub ConformanceBegin()
    ConformanceOut = FreeFile
    Open scratchPath For Output As #ConformanceOut
End Sub

Public Sub ConformanceEnd(ByVal kind As String, ByVal area As String, ByVal index As Long, ByVal errorNumber As Long)
    Dim f As Integer
    Dim printed As String

    Close #ConformanceOut
    f = FreeFile
    Open scratchPath For Binary Access Read As #f
    printed = Space$(LOF(f))
    If Len(printed) > 0 Then Get #f, , printed
    Close #f

    Print #recordingFile, "{""kind"":" & JsonText(kind) & ",""area"":" & JsonText(area) & ",""index"":" & index & _
        ",""printed"":" & JsonText(printed) & ",""error"":" & errorNumber & "}"
End Sub

Public Sub ConformanceFinish()
    Close #recordingFile
    Kill scratchPath
End Sub

' A JSON string literal, every character outside printable ASCII escaped (the file is written in the ANSI code page).
Private Function JsonText(ByVal text As String) As String
    Dim i As Long
    Dim code As Long
    Dim out As String

    out = """"

    For i = 1 To Len(text)
        code = AscW(Mid$(text, i, 1)) And &HFFFF&

        Select Case code
            Case 34
                out = out & "\"""
            Case 92
                out = out & "\\"
            Case 32 To 126
                out = out & ChrW$(code)
            Case Else
                out = out & "\u" & Right$("000" & Hex$(code), 4)
        End Select
    Next

    JsonText = out & """"
End Function
